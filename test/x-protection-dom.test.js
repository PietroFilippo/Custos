const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const coordinator = readFileSync(path.join(root, 'x-protection-v2.js'), 'utf8');
const mediaUtils = require('../x-media-utils.js');
const mediaUtilsSource = readFileSync(path.join(root, 'x-media-utils.js'), 'utf8');
const metadata = require('../x-metadata.js');
const verdict = require('../x-verdict.js');

function flush(window, turns = 8) {
  return new Promise(resolve => {
    function next(remaining) {
      if (!remaining) return resolve();
      window.setTimeout(() => next(remaining - 1), 0);
    }
    next(turns);
  });
}

// Waits of 2 and 8 s between the tries of a check, shortened.
const hurry = window => {
  const setTimeout = window.setTimeout.bind(window);
  window.setTimeout = (work, delay, ...rest) => setTimeout(work, delay >= 1000 ? 1 : delay, ...rest);
};

// The same waits, each ending when told to.
const heldWaits = window => {
  const waits = new Map();
  const { setTimeout, clearTimeout } = window;
  window.setTimeout = (work, delay, ...rest) => {
    if (!(delay >= 1000)) return setTimeout.call(window, work, delay, ...rest);
    const id = 'held ' + waits.size + ' ' + Math.random();
    waits.set(id, work);
    return id;
  };
  window.clearTimeout = id => { if (!waits.delete(id)) clearTimeout.call(window, id); };
  return async ({ oneByOne = false } = {}) => {
    const due = [...waits.values()];
    waits.clear();
    for (const work of due) {
      work();
      if (oneByOne) await flush(window, 4);
    }
    await flush(window, 24);
  };
};

async function startCoordinator(html, {
  config,
  classify,
  // Answers the background's check of a video file; without one, the page
  // falls back to sampling a hidden copy of the video.
  classifyVideo = () => ({ verdict: 'safe', reason: 'unsupported', samplesChecked: 0 }),
  // What the page says while it reads a video by itself.
  readingVideo = () => true,
  prepare,
  interactions = false,
  controlMessage,
  sacredArt = false,
  url = 'https://x.com/search?q=test&src=typed_query&f=media',
} = {}) {
  const dom = new JSDOM(html, {
    url,
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const classificationMessages = [];
  const debugMessages = [];
  window.console.debug = (...args) => debugMessages.push(args);
  const contentMessageListeners = [];

  // jsdom deliberately omits layout/media playback. These shims model only
  // the browser seams the coordinator needs for discovery and classification.
  if (!Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'innerText')) {
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() { return this.textContent; },
    });
  }
  window.HTMLMediaElement.prototype.pause = function pause() {};
  window.HTMLMediaElement.prototype.load = function load() {};
  // jsdom loads no pictures: here they are there at once.
  Object.defineProperty(window.HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true });
  window.HTMLImageElement.prototype.decode = () => Promise.resolve();
  // jsdom never loads image resources: paintings "decode" on the next timer
  // turn so decode-gated artwork application stays observable. Tests can set
  // window.__artImageLoader to control when a painting finishes loading.
  window.Image = function FixtureArtImage() {
    const image = window.document.createElement('img');
    image.decode = () => Promise.resolve();
    let value = '';
    Object.defineProperty(image, 'src', {
      configurable: true,
      get: () => value,
      set(next) {
        value = next;
        const loader = window.__artImageLoader ||
          (target => window.setTimeout(() => target.dispatchEvent(new window.Event('load')), 0));
        loader(image);
      },
    });
    return image;
  };
  // Pixels differ by the time a video is at, as its frames do.
  window.HTMLCanvasElement.prototype.getContext = function getContext() {
    let time = 0;
    return {
      clearRect() {},
      drawImage(source) { time = source.currentTime || 0; },
      getImageData() {
        const size = verdict.MODEL_INPUT_SIZE;
        const data = new Uint8ClampedArray(size * size * 4).fill(255);
        data[0] = Math.round(time * 10);
        return { data, width: size, height: size };
      },
    };
  };

  window.IntersectionObserver = class IntersectionObserver {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      window.setTimeout(() => this.callback([{ isIntersecting: true, target }]), 0);
    }
    unobserve() {}
    disconnect() {}
  };

  window.eval(mediaUtilsSource);
  window.TabCloserXMetadata = metadata;
  window.TabCloserXVerdict = verdict;
  window.TabCloserSacredArt = ['test-painting.jpg'];
  window.TabCloserQuotes = [];
  window.browser = {
    storage: {
      local: {
        get: async () => ({
          xProtection: {
            ...(config || {
              labeled: { enabled: true },
              model: { enabled: true, sensitivity: 'balanced' },
            }),
            ...(sacredArt ? { sacredArt: true } : {}),
          },
        }),
      },
    },
    runtime: {
      getURL: value => 'moz-extension://tabcloser/' + value,
      onMessage: {
        addListener(listener) { contentMessageListeners.push(listener); },
      },
      async sendMessage(message) {
        if (message.type.startsWith('xControl')) return controlMessage ? controlMessage(message) : { ok: true, posts: [], media: [], revealDailySec: 0 };
        if (message.type === 'classifyXVideo') return classifyVideo(message);
        if (message.type === 'takeVideoPlace' || message.type === 'keepVideoLooks') return readingVideo(message);
        classificationMessages.push(message);
        return classify ? classify(message) : { verdict: 'safe', reason: 'visual' };
      },
    },
  };

  prepare?.(window);
  window.eval(readFileSync(path.join(root, 'common.js'), 'utf8'));
  window.eval(coordinator);
  if (interactions) window.eval(readFileSync(path.join(root, 'x-interactions.js'), 'utf8'));
  await flush(window);

  return {
    classificationMessages,
    dom,
    debugMessages,
    async sendContentMessage(message) {
      assert.ok(contentMessageListeners.length, 'content-script message listener was not registered');
      const results = contentMessageListeners.map(listener => listener(message));
      await flush(window);
      return Promise.all(results);
    },
    window,
  };
}

test('a native X mature-content warning tile is replaced and cannot open the post', async () => {
  const harness = await startCoordinator(`
    <main>
      <a id="warning-tile" href="/example/status/1234567890">
        <div><span>Warning: Nudity</span></div>
      </a>
    </main>
  `, { sacredArt: true,
    config: {
      labeled: { enabled: true },
      model: { enabled: false, sensitivity: 'balanced' },
    },
  });

  try {
    const tile = harness.window.document.getElementById('warning-tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'protected');
    assert.equal(tile.dataset.tabcloserMediaReason, 'metadata');
    assert.ok(tile.querySelector('.tabcloser-media-overlay-art'), 'warning tile should show replacement art');
    assert.ok(tile.querySelector('.tabcloser-overlay-artwork'), 'the full painting should render above its fill backdrop');
    assert.ok(tile.getAttribute('data-tabcloser-overlay-host') === 'static', 'a genuinely static host needs the positioning fallback');

    const click = new harness.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    assert.equal(tile.dispatchEvent(click), false, 'protected warning tile navigation must be canceled');
    assert.equal(click.defaultPrevented, true);
  } finally {
    harness.dom.window.close();
  }
});

test('a blob-streamed video uses its poster without sampling or seeking the player', async () => {
  const harness = await startCoordinator(`
    <article>
      <a href="/example/status/9876543210/video/1">
        <div id="video-root" data-testid="videoComponent">
          <video id="video" poster="https://pbs.twimg.com/amplify_video_thumb/987/img/poster.jpg"
            src="blob:https://x.com/fixture-video"></video>
        </div>
      </a>
    </article>
  `, {
    prepare(window) {
      const video = window.document.getElementById('video');
      let currentTime = 7;
      window.__videoSeekCount = 0;
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => currentTime,
        set(value) {
          window.__videoSeekCount += 1;
          currentTime = Number(value);
        },
      });
      video.muted = false;
    },
  });

  try {
    const video = harness.window.document.getElementById('video');
    const videoRoot = harness.window.document.getElementById('video-root');
    assert.equal(videoRoot.dataset.tabcloserMediaState, 'safe');
    assert.equal(videoRoot.dataset.tabcloserMediaReason, 'visual');
    assert.deepEqual(harness.classificationMessages.map(message => message.kind), ['url']);
    assert.equal(harness.window.__videoSeekCount, 0);
    assert.equal(video.currentTime, 7);
    assert.equal(video.muted, false);
  } finally {
    harness.dom.window.close();
  }
});

function configureFixtureVideo(window, video, source = '') {
  let currentTime = 0;
  Object.defineProperties(video, {
    currentSrc: { configurable: true, get: () => source },
    currentTime: {
      configurable: true,
      get: () => currentTime,
      set(value) {
        currentTime = Number(value);
        window.queueMicrotask(() => video.dispatchEvent(new window.Event('seeked')));
      },
    },
    duration: { configurable: true, get: () => 20 },
    readyState: { configurable: true, get: () => 4 },
    buffered: {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => 20 }),
    },
  });
}

// Every <video> the coordinator creates (its hidden copy) plays this fixture.
function probeFixture(window, source) {
  const createElement = window.document.createElement.bind(window.document);
  window.document.createElement = function createElementWithVideoProbe(tagName, options) {
    const element = createElement(tagName, options);
    if (String(tagName).toLowerCase() === 'video') configureFixtureVideo(window, element, source);
    return element;
  };
}

function laterFrameClassifier(message) {
  if (message.kind === 'url') return { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
  const time = Number(message.mediaKey.match(/\|t=([\d.]+)$/)?.[1] || 0);
  // Sure (0.8 or more): decisive on its own.
  return time >= 5
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.02 };
}

test('a generic status-link video tile in media search is released after poster classification', async () => {
  const harness = await startCoordinator(
    '<main>' +
      '<a id="video-tile" href="/example/status/2222222222">' +
        '<img src="https://pbs.twimg.com/amplify_video_thumb/222/img/poster.jpg">' +
        '<video id="grid-video"></video>' +
      '</a>' +
    '</main>',
    {
      prepare(window) {
        configureFixtureVideo(window, window.document.getElementById('grid-video'), 'blob:https://x.com/grid-video');
      },
      classify: laterFrameClassifier,
    },
  );

  try {
    const tile = harness.window.document.getElementById('video-tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'safe');
    assert.equal(harness.classificationMessages.some(message => message.kind === 'frame'), false);
  } finally {
    harness.dom.window.close();
  }
});

// X normally delivers the address of a video's file before it draws the post,
// but not always.
async function lateAddressHarness(url, classify) {
  const h = await startCoordinator(
    '<main><a id="poster-tile" href="/example/status/2233333333">' +
      '<img src="https://pbs.twimg.com/amplify_video_thumb/223/img/poster.jpg">' +
    '</a></main>',
    { url, classify, prepare: window => probeFixture(window, 'https://video.twimg.com/amplify_video/223/vid/low.mp4') },
  );
  const tile = h.window.document.getElementById('poster-tile');
  assert.equal(tile.dataset.tabcloserMediaState, 'safe');
  await sendDirectVideoMetadata(h, '2233333333', 'https://video.twimg.com/amplify_video/223/vid/low.mp4');
  return { h, tile };
}

test('a safe poster-only X video thumbnail is released without waiting for a player', async () => {
  const { h, tile } = await lateAddressHarness('https://x.com/home', () => ({ verdict: 'safe', reason: 'visual' }));
  try {
    assert.equal(tile.dataset.tabcloserMediaState, 'safe');
    assert.equal(tile.dataset.tabcloserMediaReason, 'visual');
    assert.deepEqual(h.classificationMessages.map(message => message.kind), ['url']);
  } finally { h.dom.window.close(); }
});

test('on the Media tab, a tile released on its thumbnail is checked again when its video address arrives', async () => {
  const { h, tile } = await lateAddressHarness('https://x.com/search?q=test&f=media', laterFrameClassifier);
  try {
    assert.equal(tile.dataset.tabcloserMediaState, 'protected', 'the frames must be checked, not only the harmless thumbnail');
    assert.ok(h.classificationMessages.some(message => message.kind === 'frame'));
  } finally { h.dom.window.close(); }
});

test('a mature video poster still protects an otherwise unlabeled video', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/2244444445/video/1">' +
      '<div id="mature-poster-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/224/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    { classify: () => ({ verdict: 'protect', reason: 'visual' }) },
  );

  try {
    const root = harness.window.document.getElementById('mature-poster-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.deepEqual(harness.classificationMessages.map(message => message.kind), ['url']);
  } finally {
    harness.dom.window.close();
  }
});

test('a VPN-unlabeled blob video checks bounded detached frames without seeking the visible player', async () => {
  const tweetId = '2077422949787959667';
  const directSource = 'https://video.twimg.com/amplify_video/207742/vid/low.mp4?tag=14';
  const harness = await startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="vpn-video-root" data-testid="videoComponent">' +
        '<video id="vpn-visible-video" poster="https://pbs.twimg.com/amplify_video_thumb/207742/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      prepare(window) {
        const visibleVideo = window.document.getElementById('vpn-visible-video');
        let visibleTime = 7;
        window.__visibleSeekCount = 0;
        Object.defineProperties(visibleVideo, {
          currentSrc: { configurable: true, get: () => 'blob:https://x.com/vpn-visible-video' },
          currentTime: {
            configurable: true,
            get: () => visibleTime,
            set(value) {
              window.__visibleSeekCount += 1;
              visibleTime = Number(value);
            },
          },
        });

        probeFixture(window, directSource);
      },
      classify(message) {
        if (message.kind === 'url') return { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
        const time = Number(message.mediaKey.match(/\|t=([\d.]+)$/)?.[1] || 0);
        return time >= 5
          ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 }
          : { verdict: 'safe', reason: 'visual', adultScore: 0.02 };
      },
    },
  );

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: directSource },
      },
    });
    await flush(harness.window, 24);

    const root = harness.window.document.getElementById('vpn-video-root');
    const visibleVideo = harness.window.document.getElementById('vpn-visible-video');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.deepEqual(harness.classificationMessages.map(message => message.kind), ['url', 'frame', 'frame']);
    assert.equal(harness.window.__visibleSeekCount, 0);
    assert.equal(visibleVideo.currentTime, 7);
    assert.equal(harness.window.document.querySelector('.tabcloser-video-probe'), null,
      'the detached probe must always be removed');
  } finally {
    harness.dom.window.close();
  }
});


test('a failed detached video probe is removed and cannot leave media hidden forever', async () => {
  const tweetId = '2077422949787959668';
  const directSource = 'https://video.twimg.com/amplify_video/207742/vid/unavailable.mp4?tag=14';
  const harness = await startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="failed-probe-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/207742/img/safe-poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      prepare(window) {
        hurry(window);
        const appendChild = window.document.documentElement.appendChild.bind(window.document.documentElement);
        window.document.documentElement.appendChild = function appendWithProbeFailure(node) {
          const result = appendChild(node);
          if (node.classList?.contains('tabcloser-video-probe')) {
            window.queueMicrotask(() => node.dispatchEvent(new window.Event('error')));
          }
          return result;
        };
      },
      classify: () => ({ verdict: 'safe', reason: 'visual' }),
    },
  );

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: directSource },
      },
    });
    await flush(harness.window, 20);

    const root = harness.window.document.getElementById('failed-probe-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(harness.window.document.querySelector('.tabcloser-video-probe'), null);
  } finally {
    harness.dom.window.close();
  }
});


test('a video whose poster could not be checked stays covered for two more tries, and is never remembered as safe', async () => {
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/226/img/poster.jpg';
  const player = id => '<article><a href="/example/status/' + id + '/video/1"><div id="player-' + id + '" data-testid="videoComponent">' +
    '<video poster="' + poster + '"></video></div></a></article>';
  for (const [answers, outcome] of [[['error', 'protect'], 'protected'], [['lost', 'timeout', 'safe'], 'safe'], [['invalid', 'invalid', 'invalid'], 'safe'], [['error', 'error', 'error'], 'safe']]) {
    const left = answers.slice();
    const states = [];
    const h = await startCoordinator('<main>' + player('2244444447') + '</main>', {
      url: 'https://x.com/home',
      // The waits between tries are 2 and 8 s.
      prepare(window) {
        const setTimeout = window.setTimeout.bind(window);
        window.setTimeout = (work, delay, ...rest) => setTimeout(work, delay >= 1000 ? 1 : delay, ...rest);
        const watched = window.document.getElementById('player-2244444447');
        new window.MutationObserver(() => states.push(watched.dataset.tabcloserMediaState)).observe(watched, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      },
      classify() {
        const answer = left.shift() || 'protect';
        if (answer === 'lost') throw new Error('background restarted');
        return answer === 'protect' || answer === 'safe' ? { verdict: answer, reason: 'visual', adultScore: answer === 'protect' ? 0.95 : 0.01 } : { verdict: 'protect', reason: answer };
      },
    });
    try {
      await flush(h.window, 40);
      const state = id => h.window.document.getElementById('player-' + id).dataset.tabcloserMediaState;
      assert.equal(state('2244444447'), outcome, answers.join());
      assert.equal(left.length, 0, 'every answer was asked for');
      assert.equal(states.indexOf('safe'), outcome === 'safe' ? states.length - 1 : -1, 'nothing is shown before the last try: ' + states);
      if (answers.join() === 'error,error,error') {
        h.window.document.querySelector('main').insertAdjacentHTML('beforeend', player('2244444448'));
        await flush(h.window, 20);
        assert.equal(state('2244444448'), 'protected', 'the same poster elsewhere is checked, not trusted');
      }
    } finally { h.dom.window.close(); }
  }
});

test('a player in a post with nothing to check stays covered for two more tries, and is checked at once when X names its video', async () => {
  const file = 'https://video.twimg.com/ext_tw_video/991/pu/vid/low.mp4';
  const post = '<article><a href="/someone/status/991"><time>1h</time></a><div id="player" data-testid="videoComponent"><video src="blob:https://x.com/9a1c"></video></div></article>';
  for (const [name, named, outcome] of [['never named', false, 'safe'], ['named late', true, 'protected']]) {
    const states = [];
    const waits = [];
    const h = await startCoordinator('<main></main>', {
      url: 'https://x.com/home',
      prepare(window) {
        const setTimeout = window.setTimeout.bind(window);
        // The waits between tries are 2 and 8 s: each ends when told to.
        window.setTimeout = (work, delay, ...rest) => (delay >= 1000 ? waits.push(work) : setTimeout(work, delay, ...rest));
      },
      classifyVideo: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.95, samplesChecked: 1, frames: [{ t: 1, full: 0.95, crop: null }] }),
    });
    try {
      h.window.document.querySelector('main').innerHTML = post;
      const player = h.window.document.getElementById('player');
      const state = () => player.dataset.tabcloserMediaState;
      new h.window.MutationObserver(() => states.push(state())).observe(player, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      await flush(h.window, 12);
      assert.equal(state(), 'protected', name + ': nothing of it was looked at');
      if (named) {
        await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 991: file } } });
        await flush(h.window, 12);
        assert.equal(player.dataset.tabcloserMediaReason, 'visual', name + ': its frames were looked at without waiting for the next try');
      } else {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          assert.equal(state(), 'protected', name);
          for (const work of waits.splice(0)) work();
          await flush(h.window, 12);
        }
      }
      assert.equal(state(), outcome, name);
      assert.equal(states.filter(value => value === 'safe').length, outcome === 'safe' ? 1 : 0, name + ': ' + states);
    } finally { h.dom.window.close(); }
  }
});

test('a video that is no post of anyone is not held back: the preview of an upload, or a chat', async () => {
  const h = await startCoordinator('<main><form><div id="preview"><video src="blob:https://x.com/own"></video></div></form></main>', { url: 'https://x.com/compose/post' });
  try {
    const preview = h.window.document.querySelector('[data-tabcloser-media-state]');
    assert.equal(preview.dataset.tabcloserMediaState, 'safe');
  } finally { h.dom.window.close(); }
});

// X's data can be missing: a tab that was open before Custos started.
test('a GIF X’s data has not named is checked by the file its player names', async () => {
  const file = 'https://video.twimg.com/tweet_video/HZgif.mp4';
  const asked = [];
  const h = await startCoordinator('<article><a href="/someone/status/992"><time>1h</time></a><div id="gif" data-testid="videoComponent">' +
    '<video poster="https://pbs.twimg.com/tweet_video_thumb/HZgif?format=jpg&name=small" src="' + file + '"></video></div></article>', {
    url: 'https://x.com/home',
    classifyVideo(message) {
      asked.push(message.url);
      return { verdict: 'protect', reason: 'visual', adultScore: 0.95, samplesChecked: 1, frames: [{ t: 1, full: 0.95, crop: null }] };
    },
  });
  try {
    await flush(h.window, 12);
    assert.deepEqual(asked, [file]);
    assert.equal(h.window.document.getElementById('gif').dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

test('mounting a source-less video does not trigger frame classification', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/3333333333">' +
      '<div id="late-video-root" data-testid="videoComponent">' +
        '<img src="https://pbs.twimg.com/amplify_video_thumb/333/img/poster.jpg">' +
      '</div>' +
    '</a></article>',
    { classify: laterFrameClassifier },
  );

  try {
    const root = harness.window.document.getElementById('late-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');

    const video = harness.window.document.createElement('video');
    configureFixtureVideo(harness.window, video);
    root.appendChild(video);
    await flush(harness.window, 16);

    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(harness.classificationMessages.some(message => message.kind === 'frame'), false);
  } finally {
    harness.dom.window.close();
  }
});


test('outer tweet metadata does not censor a safe quoted tweet in the same article', async () => {
  const harness = await startCoordinator(`
    <article>
      <a href="/outer/status/5555555555/photo/1">
        <div id="outer-root" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/outer.jpg"></div>
      </a>
      <div id="quoted-card" role="link">
        <div id="quoted-text" data-testid="tweetText">A safe quoted post</div>
        <a href="/quoted/status/6666666666/photo/1">
          <div id="quoted-root" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted.jpg"></div>
        </a>
      </div>
    </article>
  `, {
    config: {
      labeled: { enabled: true },
      model: { enabled: true, sensitivity: 'balanced' },
      replaceText: true,
    },
    prepare(window) {
      window.TabCloserQuotes = [{ text: 'Replacement', author: 'Author' }];
    },
  });

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: ['5555555555'] },
    });

    const outer = harness.window.document.getElementById('outer-root');
    const quoted = harness.window.document.getElementById('quoted-root');
    const quotedText = harness.window.document.getElementById('quoted-text');
    assert.equal(outer.dataset.tabcloserMediaState, 'protected');
    assert.equal(quoted.dataset.tabcloserMediaState, 'safe', 'nested quoted media belongs to a separate tweet layer');
    assert.equal(quotedText.dataset.tabcloserQuoted, undefined);
    assert.equal(quotedText.hasAttribute('data-tabcloser-hidden-text'), false);
    assert.equal(harness.window.document.querySelector('.tabcloser-quote'), null);
  } finally {
    harness.dom.window.close();
  }
});

test('turning protection off cancels an in-flight video-poster classification', async () => {
  const posterResolvers = [];
  const harness = await startCoordinator(
    '<article><a href="/example/status/7777777777/video/1">' +
      '<div id="cancel-root" data-testid="videoComponent"><video id="cancel-video" poster="https://pbs.twimg.com/amplify_video_thumb/777/img/poster.jpg"></video></div>' +
    '</a></article>',
    {
      prepare(window) {
        configureFixtureVideo(window, window.document.getElementById('cancel-video'));
      },
      classify() {
        return new Promise(resolve => { posterResolvers.push(resolve); });
      },
    },
  );

  try {
    const inFlightCount = harness.classificationMessages.length;
    assert.ok(inFlightCount > 0, 'the poster should be awaiting a verdict');
    await harness.sendContentMessage({
      type: 'xProtectionChanged',
      xProtection: {
        labeled: { enabled: false },
        model: { enabled: false, sensitivity: 'balanced' },
      },
    });
    for (const resolve of [...posterResolvers]) resolve({ verdict: 'safe', reason: 'visual' });
    await flush(harness.window, 12);

    const root = harness.window.document.getElementById('cancel-root');
    assert.equal(harness.window.document.documentElement.dataset.tabcloserXProtection, 'off');
    assert.equal(root.dataset.tabcloserMediaState, undefined, 'turning protection off must clear the media state');
    assert.equal(harness.classificationMessages.length, inFlightCount, 'no further poster work may start after protection is disabled');
  } finally {
    harness.dom.window.close();
  }
});

// What X's client does to <html> when it takes over a page (late December 2026).
const takeOverRoot = html => {
  while (html.attributes.length) html.removeAttributeNode(html.attributes[0]);
  html.setAttribute('lang', 'en');
};

for (const [name, labeled, model, mark] of [
  ['off', false, false, 'off'], ['X labels only', true, false, 'labeled'], ['the classifier', true, true, 'full'],
]) {
  test(`the marks on <html> come back when X clears its attributes, with ${name}`, async () => {
    const harness = await startCoordinator('<main></main>', {
      config: { labeled: { enabled: labeled }, model: { enabled: model, sensitivity: 'balanced' }, blockLike: true },
    });
    try {
      const html = harness.window.document.documentElement;
      takeOverRoot(html);
      await flush(harness.window);
      assert.equal(html.dataset.tabcloserXProtection, mark);
      assert.equal(html.hasAttribute('data-tabcloser-block-like'), mark !== 'off');
      assert.equal(html.lang, 'en');

      // A later change of the settings still counts, also after X did it again.
      await harness.sendContentMessage({ type: 'xProtectionChanged', xProtection: { labeled: { enabled: mark === 'off' }, model: { enabled: false } } });
      takeOverRoot(html);
      await flush(harness.window);
      assert.equal(html.dataset.tabcloserXProtection, mark === 'off' ? 'labeled' : 'off');
      assert.equal(html.hasAttribute('data-tabcloser-block-like'), false);

      // Never a tug-of-war with another copy of the script, as after an update.
      html.dataset.tabcloserXProtection = 'full';
      await flush(harness.window);
      assert.equal(html.dataset.tabcloserXProtection, 'full');
    } finally {
      harness.dom.window.close();
    }
  });
}

test('visibility-only TweetDetail metadata protects the current detail video', async () => {
  const harness = await startCoordinator(

    '<div id="modal-video-root" data-testid="videoComponent">' +
      '<img src="https://pbs.twimg.com/amplify_video_thumb/444/img/poster.jpg">' +
    '</div>',
    { url: 'https://x.com/example/status/4444444444/video/1' },
  );

  try {
    const root = harness.window.document.getElementById('modal-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    const extracted = metadata.extractSensitiveMedia({
      data: {
        result: {
          __typename: 'TweetWithVisibilityResults',
          tweet: {
            rest_id: '4444444444',
            legacy: { possibly_sensitive: true },
          },
          limitedActionResults: { limited_actions: [{ action: 'DoNotAllow' }] },
        },
      },
    });
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: extracted,
    });
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(harness.debugMessages.some(([, serialized]) => {
      const diagnostic = JSON.parse(serialized);
      return diagnostic?.event === 'metadata-applied' &&
        diagnostic.pageStatusId === '4444444444' &&
        diagnostic.pageTweetKnownSensitive === true &&
        diagnostic.matchedRoots.some(match => match.statusId === '4444444444');
    }));
    assert.equal(root.dataset.tabcloserMediaReason, 'metadata');
  } finally {
    harness.dom.window.close();
  }
});

test('nested X media roots are classified once instead of again through their status link', async () => {
  const harness = await startCoordinator(
    '<main><a href="/example/status/2211111111">' +
      '<div id="single-root" data-testid="tweetPhoto">' +
        '<img src="https://pbs.twimg.com/media/single.jpg">' +
      '</div>' +
    '</a></main>',
  );

  try {
    assert.equal(harness.window.document.getElementById('single-root').dataset.tabcloserMediaState, 'safe');
    assert.equal(harness.classificationMessages.length, 1, 'the containing status link must not become a duplicate root');
  } finally {
    harness.dom.window.close();
  }
});

test('replacement artwork never becomes a media root or classifier input', async () => {
  const harness = await startCoordinator(
    '<main><a href="/example/status/2244444444/photo/1">' +
      '<div id="painted-root" data-testid="tweetPhoto">' +
        '<img src="https://pbs.twimg.com/media/protected.jpg">' +
      '</div>' +
    '</a></main>',
    { sacredArt: true, classify: () => ({ verdict: 'protect', reason: 'visual' }) },
  );

  try {
    await flush(harness.window, 20);
    const root = harness.window.document.getElementById('painted-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(root.closest('a').querySelector('.tabcloser-overlay-artwork'));
    assert.equal(harness.classificationMessages.length, 1, 'adding replacement art must not requeue the protected tile');
    assert.equal(
      harness.classificationMessages.some(message => String(message.url || '').startsWith('moz-extension:')),
      false,
      'extension-owned artwork must never be classified',
    );
  } finally {
    harness.dom.window.close();
  }
});

test('an absolutely positioned X grid anchor keeps its positioning', async () => {
  const harness = await startCoordinator(
    '<div style="position:relative;padding-bottom:100%">' +
      '<a id="absolute-tile" style="position:absolute;inset:0" href="/example/status/2255555555">' +
        '<span>Warning: Nudity</span>' +
      '</a>' +
    '</div>',
    {
      config: {
        labeled: { enabled: true },
        model: { enabled: false, sensitivity: 'balanced' },
      },
    },
  );

  try {
    const tile = harness.window.document.getElementById('absolute-tile');
    assert.ok(tile.hasAttribute('data-tabcloser-overlay-host'));
    assert.equal(tile.getAttribute('data-tabcloser-overlay-host') === 'static', false);
    assert.equal(harness.window.getComputedStyle(tile).position, 'absolute');
  } finally {
    harness.dom.window.close();
  }
});

test('video poster classification does not depend on buffered ranges', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/2266666666/video/1">' +
      '<div id="buffered-root" data-testid="videoComponent">' +
        '<video id="buffered-video" poster="https://pbs.twimg.com/amplify_video_thumb/226/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      prepare(window) {
        const video = window.document.getElementById('buffered-video');
        configureFixtureVideo(window, video, 'blob:https://x.com/slow-vpn-video');
        Object.defineProperty(video, 'buffered', {
          configurable: true,
          get: () => ({ length: 1, start: () => 0, end: () => 1 }),
        });
      },
    },
  );

  try {
    const root = harness.window.document.getElementById('buffered-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(
      harness.classificationMessages.some(message => /\|t=(?:5|10|15|19)/.test(message.mediaKey || '')),
      false,
      'classification must not trigger remote segment loads by seeking beyond the buffer',
    );
  } finally {
    harness.dom.window.close();
  }
});

test('replacement artwork stays stable while X changes the media source', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/2277777777/photo/1">' +
      '<div id="stable-art-root" data-testid="tweetPhoto">' +
        '<img id="stable-art-image" src="https://pbs.twimg.com/media/source-0.jpg">' +
      '</div>' +
    '</a></article>',
    {
      sacredArt: true,
      prepare(window) {
        window.TabCloserSacredArt = Array.from({ length: 97 }, (_, index) => 'painting-' + index + '.jpg');
      },
      classify: () => ({ verdict: 'protect', reason: 'visual' }),
    },
  );

  try {
    await flush(harness.window, 20);
    const root = harness.window.document.getElementById('stable-art-root');
    const image = harness.window.document.getElementById('stable-art-image');
    const host = root.closest('a');
    const firstArtwork = host.querySelector('.tabcloser-overlay-artwork')?.style.backgroundImage;
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.ok(firstArtwork);

    for (let index = 1; index <= 3; index += 1) {
      image.src = 'https://pbs.twimg.com/media/source-' + index + '.jpg';
      await flush(harness.window, 16);
      assert.equal(root.dataset.tabcloserMediaState, 'protected');
      assert.equal(host.querySelector('.tabcloser-overlay-artwork')?.style.backgroundImage, firstArtwork);
    }
  } finally {
    harness.dom.window.close();
  }
});

test('buffer growth does not reclassify a verified video poster', async () => {
  let bufferedEnd = 1;
  const harness = await startCoordinator(
    '<article><a href="/example/status/2288888888/video/1">' +
      '<div id="progress-root" data-testid="videoComponent">' +
        '<video id="progress-video" poster="https://pbs.twimg.com/amplify_video_thumb/228/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      prepare(window) {
        const video = window.document.getElementById('progress-video');
        configureFixtureVideo(window, video, 'blob:https://x.com/progressive-vpn-video');
        Object.defineProperty(video, 'buffered', {
          configurable: true,
          get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
        });
      },
      classify: laterFrameClassifier,
    },
  );

  try {
    const root = harness.window.document.getElementById('progress-root');
    const video = harness.window.document.getElementById('progress-video');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    const classificationsBeforeGrowth = harness.classificationMessages.length;

    bufferedEnd = 20;
    video.dispatchEvent(new harness.window.Event('progress'));
    await new Promise(resolve => harness.window.setTimeout(resolve, 150));
    await flush(harness.window, 24);

    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(harness.classificationMessages.length, classificationsBeforeGrowth);
  } finally {
    harness.dom.window.close();
  }
});

test('MediaSource buffer growth without an event does not reclassify a verified poster', async () => {
  let bufferedEnd = 1;
  const harness = await startCoordinator(
    '<article><a href="/example/status/2299999999/video/1">' +
      '<div id="eventless-root" data-testid="videoComponent">' +
        '<video id="eventless-video" poster="https://pbs.twimg.com/amplify_video_thumb/229/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      prepare(window) {
        const video = window.document.getElementById('eventless-video');
        configureFixtureVideo(window, video, 'blob:https://x.com/eventless-mediasource-video');
        Object.defineProperty(video, 'buffered', {
          configurable: true,
          get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
        });
      },
    },
  );

  try {
    const root = harness.window.document.getElementById('eventless-root');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    const classificationsBeforeGrowth = harness.classificationMessages.length;

    bufferedEnd = 20;
    await new Promise(resolve => harness.window.setTimeout(resolve, 400));
    await flush(harness.window, 24);

    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(harness.classificationMessages.length, classificationsBeforeGrowth);
  } finally {
    harness.dom.window.close();
  }
});

test('a safe blob video is released only after its time and mute state are restored', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/2300000000/video/1">' +
      '<div id="restore-root" data-testid="videoComponent">' +
        '<video id="restore-video" poster="https://pbs.twimg.com/amplify_video_thumb/230/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      prepare(window) {
        const root = window.document.getElementById('restore-root');
        const video = window.document.getElementById('restore-video');
        let currentTime = 0;
        Object.defineProperties(video, {
          currentSrc: { configurable: true, get: () => 'blob:https://x.com/restore-video' },
          currentTime: {
            configurable: true,
            get: () => currentTime,
            set(value) {
              const nextTime = Number(value);
              const delay = nextTime === 0 && currentTime > 0 ? 50 : 0;
              window.setTimeout(() => {
                currentTime = nextTime;
                video.dispatchEvent(new window.Event('seeked'));
              }, delay);
            },
          },
          duration: { configurable: true, get: () => 20 },
          readyState: { configurable: true, get: () => 4 },
          buffered: {
            configurable: true,
            get: () => ({ length: 1, start: () => 0, end: () => 20 }),
          },
        });
        video.muted = false;
        window.__safePlaybackSnapshot = null;
        new window.MutationObserver(() => {
          if (root.dataset.tabcloserMediaState === 'safe' && !window.__safePlaybackSnapshot) {
            window.__safePlaybackSnapshot = { currentTime: video.currentTime, muted: video.muted };
          }
        }).observe(root, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      },
    },
  );

  try {
    const root = harness.window.document.getElementById('restore-root');
    await new Promise(resolve => harness.window.setTimeout(resolve, 100));
    await flush(harness.window, 20);

    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.deepEqual(harness.window.__safePlaybackSnapshot, { currentTime: 0, muted: false });
  } finally {
    harness.dom.window.close();
  }
});

test('a fully verified detail video stays safe when X remounts its timeline poster', async () => {
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/231/img/poster.jpg';
  const harness = await startCoordinator(
    '<main id="route"><article><a href="/example/status/2311111111/video/1">' +
      '<div id="detail-root" data-testid="videoComponent">' +
        '<video id="detail-video" poster="' + poster + '"></video>' +
      '</div>' +
    '</a></article></main>',
    {
      prepare(window) {
        configureFixtureVideo(
          window,
          window.document.getElementById('detail-video'),
          'blob:https://x.com/detail-safe-video',
        );
      },
    },
  );

  try {
    assert.equal(harness.window.document.getElementById('detail-root').dataset.tabcloserMediaState, 'safe');
    const classificationsBeforeRemount = harness.classificationMessages.length;
    const route = harness.window.document.getElementById('route');
    route.innerHTML =
      '<article><a href="/example/status/2311111111">' +
        '<div id="timeline-root" data-testid="tweetPhoto">' +
          '<img src="' + poster + '">' +
        '</div>' +
      '</a></article>';
    await flush(harness.window, 24);

    const timelineRoot = harness.window.document.getElementById('timeline-root');
    assert.equal(timelineRoot.dataset.tabcloserMediaState, 'safe');
    assert.equal(timelineRoot.dataset.tabcloserMediaReason, 'visual');
    assert.equal(
      harness.classificationMessages.length,
      classificationsBeforeRemount,
      'the same stable video poster must reuse the completed detail verification',
    );
  } finally {
    harness.dom.window.close();
  }
});

test('poster verification never seeks an HLS video to expand its buffer', async () => {
  let currentTime = 0;
  let bufferedEnd = 18;
  const harness = await startCoordinator(
    '<article><a href="/example/status/2322222222/video/1">' +
      '<div id="windowed-root" data-testid="videoComponent">' +
        '<video id="windowed-video" poster="https://pbs.twimg.com/amplify_video_thumb/232/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      prepare(window) {
        const video = window.document.getElementById('windowed-video');
        Object.defineProperties(video, {
          currentSrc: { configurable: true, get: () => 'blob:https://x.com/windowed-hls-video' },
          currentTime: {
            configurable: true,
            get: () => currentTime,
            set(value) {
              const nextTime = Number(value);
              currentTime = nextTime;
              window.queueMicrotask(() => video.dispatchEvent(new window.Event('seeked')));
              if (nextTime < 15) return;
              window.setTimeout(() => {
                if (currentTime >= nextTime - 0.02) {
                  bufferedEnd = Math.max(bufferedEnd, Math.min(60, nextTime + 18));
                }
              }, 50);
            },
          },
          duration: { configurable: true, get: () => 60 },
          readyState: { configurable: true, get: () => 4 },
          buffered: {
            configurable: true,
            get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
          },
        });
        video.muted = false;
      },
    },
  );

  try {
    const root = harness.window.document.getElementById('windowed-root');
    const video = harness.window.document.getElementById('windowed-video');
    await new Promise(resolve => harness.window.setTimeout(resolve, 1200));
    await flush(harness.window, 24);

    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(currentTime, 0, 'the original playback position must be restored after the final verdict');
    assert.equal(video.muted, false, 'the original mute state must be restored after the final verdict');
    assert.equal(
      harness.classificationMessages.some(message => message.kind === 'frame'),
      false,
      'video playback frames must never be sampled',
    );
  } finally {
    harness.dom.window.close();
  }
});

test('a direct-video mature verdict persists for remounted media without a second probe', async () => {
  const tweetId = '3011111111111111111';
  const otherTweetId = '3022222222222222222';
  const directSource = 'https://video.twimg.com/amplify_video/301111/vid/low.mp4?tag=14';
  const harness = await startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="session-video-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/301111/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      sacredArt: true,
      prepare(window) {
        probeFixture(window, directSource);
      },
      classify: laterFrameClassifier,
    },
  );

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: directSource },
      },
    });
    await flush(harness.window, 24);

    const root = harness.window.document.getElementById('session-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    const frameMessagesAfterDetail = harness.classificationMessages.filter(message => message.kind === 'frame').length;
    assert.ok(frameMessagesAfterDetail > 0, 'the detail view must have probed the direct video');

    // Simulate navigating back to the Media tab: X remounts the grid with
    // poster-only tiles for the same tweet and an unrelated one.
    harness.window.document.body.innerHTML =
      '<main>' +
        '<a id="regrid-tile" href="/example/status/' + tweetId + '/video/1">' +
          '<img src="https://pbs.twimg.com/amplify_video_thumb/301111/img/poster.jpg">' +
        '</a>' +
        '<a id="other-tile" href="/example/status/' + otherTweetId + '/video/1">' +
          '<img src="https://pbs.twimg.com/amplify_video_thumb/302222/img/other-poster.jpg">' +
        '</a>' +
      '</main>';
    await flush(harness.window, 24);

    const regridTile = harness.window.document.getElementById('regrid-tile');
    assert.equal(regridTile.dataset.tabcloserMediaState, 'protected',
      'the remounted thumbnail must inherit the session verdict');
    assert.equal(regridTile.dataset.tabcloserMediaReason, 'visual');
    assert.ok(regridTile.querySelector('.tabcloser-media-overlay-art'),
      'the remounted thumbnail must be painted immediately');

    const frameMessagesAfterRemount = harness.classificationMessages.filter(message => message.kind === 'frame').length;
    assert.equal(frameMessagesAfterRemount, frameMessagesAfterDetail,
      'the remounted tweet must not trigger a second video probe');

    const otherTile = harness.window.document.getElementById('other-tile');
    assert.equal(otherTile.dataset.tabcloserMediaState, 'safe',
      'an unrelated tweet must not inherit the verdict');
    assert.equal(otherTile.querySelector('.tabcloser-media-overlay'), null);
  } finally {
    harness.dom.window.close();
  }
});

test('a direct-video safe verdict is not propagated as protected on remount', async () => {
  const tweetId = '3033333333333333333';
  const directSource = 'https://video.twimg.com/amplify_video/303333/vid/low.mp4?tag=14';
  const harness = await startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="safe-video-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/303333/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      prepare(window) {
        probeFixture(window, directSource);
      },
      classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.01 }),
    },
  );

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: directSource },
      },
    });
    await flush(harness.window, 24);
    assert.equal(harness.window.document.getElementById('safe-video-root').dataset.tabcloserMediaState, 'safe');

    harness.window.document.body.innerHTML =
      '<main><a id="safe-regrid-tile" href="/example/status/' + tweetId + '/video/1">' +
        '<img src="https://pbs.twimg.com/amplify_video_thumb/303333/img/poster.jpg">' +
      '</a></main>';
    await flush(harness.window, 24);

    const tile = harness.window.document.getElementById('safe-regrid-tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'safe');
    assert.equal(tile.querySelector('.tabcloser-media-overlay-art'), null);
  } finally {
    harness.dom.window.close();
  }
});

test('post text is replaced when the media viewer lives outside the tweet article', async () => {
  const tweetId = '3044444444444444444';
  const directSource = 'https://video.twimg.com/amplify_video/304444/vid/low.mp4?tag=14';
  const harness = await startCoordinator(
    '<div id="outside-viewer" data-testid="videoComponent">' +
      '<video poster="https://pbs.twimg.com/amplify_video_thumb/304444/img/poster.jpg"></video>' +
    '</div>' +
    '<article id="detail-article">' +
      '<a href="/example/status/' + tweetId + '"><time>1h</time></a>' +
      '<div data-testid="tweetText">original sensitive text</div>' +
    '</article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      config: {
        labeled: { enabled: true },
        model: { enabled: true, sensitivity: 'balanced' },
        replaceText: true,
      },
      prepare(window) {
        window.TabCloserQuotes = [{ text: 'Test quote', author: 'Test Author' }];
        probeFixture(window, directSource);
      },
      classify(message) {
        return message.kind === 'frame'
          ? { verdict: 'protect', reason: 'visual', adultScore: 0.5 }
          : { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
      },
    },
  );

  try {
    await harness.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: directSource },
      },
    });
    await flush(harness.window, 24);

    const viewer = harness.window.document.getElementById('outside-viewer');
    assert.equal(viewer.dataset.tabcloserMediaState, 'protected');
    assert.equal(viewer.dataset.tabcloserMediaReason, 'visual');

    const article = harness.window.document.getElementById('detail-article');
    const text = article.querySelector('[data-testid="tweetText"]');
    assert.equal(text.dataset.tabcloserQuoted, 'yes', 'the article located by status ID must have its text replaced');
    assert.ok(text.hasAttribute('data-tabcloser-hidden-text'));
    assert.ok(article.querySelector('.tabcloser-quote'), 'a quote must replace the post text');
  } finally {
    harness.dom.window.close();
  }
});

// The fixture video lasts 20 seconds: its base frames are at 3, 10 and 17 s,
// and a suspicious look adds 6, 13 and 19 s.
function scoredFrameClassifier(scoresByTime, thumbnail = 0.01) {
  return message => {
    const time = Number(message.mediaKey.match(/\|t=([\d.]+)$/)?.[1] || 0);
    const adultScore = message.kind === 'url' ? thumbnail : scoresByTime[time] ?? 0;
    return { verdict: adultScore >= 0.5 ? 'protect' : 'safe', reason: 'visual', adultScore };
  };
}

function directVideoHarness(tweetId, directSource, classify, sensitivity = 'balanced', prepare = () => {}) {
  return startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="scored-video-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/305555/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      config: { labeled: { enabled: true }, model: { enabled: true, sensitivity } },
      prepare(window) {
        probeFixture(window, directSource);
        prepare(window);
      },
      classify,
    },
  );
}

async function sendDirectVideoMetadata(harness, tweetId, directSource) {
  await harness.sendContentMessage({
    type: 'xSensitiveMediaMetadata',
    metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { [tweetId]: directSource } },
  });
  await flush(harness.window, 24);
}

function directVideoVerdicts(harness) {
  return harness.debugMessages
    .map(args => { try { return JSON.parse(args[1]); } catch { return null; } })
    .filter(entry => entry?.event === 'direct-video-verdict');
}

test('a flagged thumbnail that is not sure waits for the frames, including a duplicate IMG poster', async () => {
  const tweetId = '2101422716305744244';
  const source = 'https://video.twimg.com/amplify_video/2101422464118956032/vid/low.mp4';
  const h = await directVideoHarness(tweetId, source, message => message.kind === 'url'
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.740412 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.01 });
  try {
    const root = h.window.document.getElementById('scored-video-root');
    const img = h.window.document.createElement('img');
    img.src = root.querySelector('video').poster;
    root.appendChild(img);
    await sendDirectVideoMetadata(h, tweetId, source);
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    assert.equal(h.classificationMessages.filter(message => message.kind === 'frame').length, 6,
      'it takes the full second pass to clear a flagged thumbnail');
  } finally { h.dom.window.close(); }
});

test('a sure thumbnail hides the video at once, without loading it, wherever the post shows up', async () => {
  const tweetId = '2101422716305744245';
  const source = 'https://video.twimg.com/amplify_video/2101422464118956033/vid/low.mp4';
  const h = await directVideoHarness(tweetId, source, message => message.url?.includes('305555')
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.83 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.01 });
  try {
    await sendDirectVideoMetadata(h, tweetId, source);
    const root = h.window.document.getElementById('scored-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.TabCloserXCoordinator.decisionFor(root).source, 'video thumbnail');
    assert.equal(h.classificationMessages.some(message => message.kind === 'frame'), false);
    h.window.document.body.innerHTML = '<main><a id="again" href="/example/status/' + tweetId + '/video/1">' +
      '<img src="https://pbs.twimg.com/amplify_video_thumb/other/img/crop.jpg"></a></main>';
    await flush(h.window, 12);
    assert.equal(h.window.document.getElementById('again').dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

test('a flagged thumbnail stays protected when frame classification is incomplete', async () => {
  const tweetId = '2101422716305744244';
  const source = 'https://video.twimg.com/amplify_video/2101422464118956032/vid/low.mp4';
  let wait;
  const h = await directVideoHarness(tweetId, source, message => message.kind === 'url'
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.74 }
    : { verdict: 'protect', reason: 'error' }, 'balanced', window => { wait = heldWaits(window); });
  try {
    await sendDirectVideoMetadata(h, tweetId, source);
    const root = h.window.document.getElementById('scored-video-root');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.deepEqual([root.dataset.tabcloserMediaState, root.dataset.tabcloserMediaReason], ['protected', 'error'], 'its frames may still clear it');
      await wait();
    }
    assert.deepEqual([root.dataset.tabcloserMediaState, root.dataset.tabcloserMediaReason], ['protected', 'visual']);
    const decision = h.window.TabCloserXCoordinator.decisionFor(root);
    assert.equal(decision.source, 'video thumbnail');
    assert.match(decision.fallback, /Incomplete frame classification/);
  } finally { h.dom.window.close(); }
});

test('a video check that could not finish is tried again, never remembered as safe', async () => {
  const tweetId = '2101422716305744246';
  const source = 'https://video.twimg.com/amplify_video/2101422464118956034/vid/low.mp4';
  let working = false;
  let wait;
  const h = await directVideoHarness(tweetId, source, message => {
    if (message.kind === 'url') return { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
    return working ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 } : { verdict: 'protect', reason: 'timeout' };
  }, 'balanced', window => { wait = heldWaits(window); });
  try {
    await sendDirectVideoMetadata(h, tweetId, source);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(h.window.document.getElementById('scored-video-root').dataset.tabcloserMediaState, 'protected', 'covered while tries are left');
      await wait();
    }
    assert.equal(h.window.document.getElementById('scored-video-root').dataset.tabcloserMediaState, 'safe',
      'a classifier failure alone never hides a video');
    working = true;
    const article = h.window.document.querySelector('article');
    article.replaceWith(article.cloneNode(true));
    for (const node of h.window.document.querySelectorAll('[data-tabcloser-media-state]')) {
      delete node.dataset.tabcloserMediaState;
      delete node.dataset.tabcloserMediaReason;
    }
    await flush(h.window, 24);
    assert.equal(h.window.document.getElementById('scored-video-root').dataset.tabcloserMediaState, 'protected',
      'the next place the video shows up gets a complete check');
  } finally { h.dom.window.close(); }
});

const controlFixture = '<article><a href="/example/status/123"><time>1h</time></a>' +
  '<div data-testid="tweetText">Original text</div><a href="/example/status/123/photo/1">' +
  '<div id="controlled-image" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/fixture.jpg"></div></a></article>';

test('manual image hides work with automatic protection off, persist on remount, and undo restores', async () => {
  const key = '123|https://pbs.twimg.com/media/fixture.jpg';
  const h = await startCoordinator(controlFixture, { interactions: true, config: {},
    controlMessage: () => ({ ok: true, posts: [], media: [key], revealDailySec: 0 }) });
  try {
    assert.equal(h.window.document.getElementById('controlled-image').dataset.tabcloserMediaReason, 'manual');
    h.window.document.body.innerHTML = controlFixture;
    await flush(h.window, 60);
    assert.equal(h.window.document.getElementById('controlled-image').dataset.tabcloserMediaReason, 'manual');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { posts: [], media: [] } });
    assert.equal(h.window.document.querySelector('.tabcloser-media-overlay'), null);
  } finally { h.dom.window.close(); }
});

test('legacy post hides cover content only and isolate quoted posts', async () => {
  const h = await startCoordinator('<article id="outer"><a href="/a/status/111">Outer</a><div data-testid="tweetText">Outer text</div>' +
    '<div id="quoted" role="link"><a href="/b/status/222">Quoted</a><div data-testid="tweetText">Quoted text</div></div></article>', {
    interactions: true, config: {}, controlMessage: () => ({ ok: true, posts: ['222'], media: [] }),
  });
  try {
    assert.equal(h.window.document.getElementById('quoted').dataset.tabcloserMediaState, undefined);
    assert.ok(h.window.document.querySelector('#quoted [data-testid="tweetText"]').hasAttribute('data-tabcloser-hidden-text'));
    assert.ok(h.window.document.querySelector('#quoted .tabcloser-manual-text-notice'));
    assert.equal(h.window.document.getElementById('outer').dataset.tabcloserMediaState, undefined);
  } finally { h.dom.window.close(); }
});

test('Why hidden exposes the actual image score and does not open the painting viewer', async () => {
  const h = await startCoordinator(controlFixture, { interactions: true,
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }) });
  try {
    let delegatedClicks = 0;
    h.window.document.addEventListener('click', () => { delegatedClicks++; });
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    h.window.document.querySelector('.tabcloser-media-actions button').dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, 'the surrounding X link must not navigate');
    assert.equal(delegatedClicks, 0, 'X delegated handlers must not receive the control click');
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /image\. Score 0\.83, cutoff 0\.50 \(balanced\)/);
    assert.equal(h.window.document.querySelector('.tabcloser-lightbox'), null);
  } finally { h.dom.window.close(); }
});

test('hold reveals presentation only, then rehides on deadline without changing the verdict', async () => {
  const messages = [];
  const h = await startCoordinator(controlFixture, { interactions: true,
    config: { model: { enabled: true }, replaceText: true },
    prepare(window) {
      Object.defineProperty(window.document, 'visibilityState', { value: 'visible' });
      window.document.hasFocus = () => true;
      window.TabCloserQuotes = [{ text: 'Test quote', author: 'Test Author' }];
    },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }),
    controlMessage(message) {
      messages.push(message);
      if (message.type === 'xControlRevealStart') return { ok: true, token: 'test', postId: '123', durationMs: 150, deadline: Date.now() + 150 };
      return { ok: true, posts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000 };
    },
  });
  try {
    h.window.document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const hold = [...h.window.document.querySelectorAll('button')].find(b => b.textContent === 'Hold to reveal');
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await flush(h.window, 2);
    const root = h.window.document.getElementById('controlled-image');
    assert.ok(root.hasAttribute('data-tabcloser-revealed'));
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(h.window.document.querySelector('[data-tabcloser-text-revealed]'));
    // Wait past the actual 150ms deadline, independently of jsdom's timer clamping.
    await new Promise(resolve => h.window.setTimeout(resolve, 220));
    assert.equal(root.hasAttribute('data-tabcloser-revealed'), false);
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(messages.some(message => message.type === 'xControlRevealEnd'));
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await flush(h.window, 2);
    assert.ok(root.hasAttribute('data-tabcloser-revealed'));
    h.window.dispatchEvent(new h.window.Event('blur'));
    assert.equal(root.hasAttribute('data-tabcloser-revealed'), false, 'losing window focus hides immediately');
  } finally { h.dom.window.close(); }
});

test('covered X carousels keep the arrows above the covers and share one reveal across slides', async () => {
  const strip = (id, count) => `<article><div class="snap-x overflow-x-auto" id="strip-${id}">${Array.from({ length: count }, (_, i) =>
    `<div class="snap-center"><div class="relative"><div inert><img src="https://pbs.twimg.com/media/P${id}_${i}.jpg"></div>
      <a class="absolute z-10" href="/nasa/status/${id}/photo/${i + 1}"></a></div></div>`).join('')}</div>
      <div><button aria-label="Next media"></button></div></article>`;
  const messages = [];
  const h = await startCoordinator('<main>' + strip('123', 4) + strip('456', 2) + '</main>', {
    url: 'https://x.com/home', interactions: true, config: { model: { enabled: true } },
    prepare(window) {
      Object.defineProperty(window.document, 'visibilityState', { value: 'visible' });
      window.document.hasFocus = () => true;
    },
    classify: () => ({ verdict: 'protect', reason: 'visual' }),
    controlMessage(message) {
      messages.push(message);
      if (message.type === 'xControlRevealStart') return { ok: true, token: 'test', postId: message.postId, durationMs: 3000 };
      return { ok: true, posts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000 };
    },
  });
  try {
    const { document, KeyboardEvent } = h.window;
    const style = document.createElement('style');
    style.textContent = readFileSync(path.join(root, 'x-protection-v3.css'), 'utf8');
    document.head.appendChild(style);
    const first = document.querySelector('#strip-123');
    const second = document.querySelector('#strip-456');
    for (const track of [first, second]) {
      assert.equal(track.querySelectorAll('.tabcloser-media-overlay').length, track.children.length);
      assert.equal(h.window.getComputedStyle(track).isolation, 'isolate', 'covers stack only within the scrolling strip');
      const next = track.parentElement.querySelector('[aria-label="Next media"]');
      let clicks = 0;
      next.addEventListener('click', () => clicks++);
      next.click();
      assert.equal(clicks, 1);
      assert.equal(document.querySelector('[data-tabcloser-revealed]'), null);
    }
    let offset = 0;
    Object.defineProperties(first, { scrollWidth: { value: 1200 }, clientWidth: { value: 300 } });
    first.getBoundingClientRect = () => new h.window.DOMRect(0, 0, 300, 200);
    first.scrollBy = ({ left }) => { offset += left; };
    [...first.children].forEach((slide, i) => {
      slide.getBoundingClientRect = () => new h.window.DOMRect(300 * i - offset, 0, 300, 200);
    });
    first.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const hold = document.querySelector('.tabcloser-hold');
    const key = (key, type = 'keydown') => hold.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
    key('ArrowRight');
    assert.equal(offset, 300);
    assert.equal(document.querySelector('[data-tabcloser-revealed]'), null);
    key(' ');
    await flush(h.window, 2);
    key('ArrowRight'); key('ArrowRight');
    assert.equal(offset, 900);
    assert.equal(first.querySelectorAll('[data-tabcloser-revealed]').length, 4);
    assert.equal(second.querySelector('[data-tabcloser-revealed]'), null);
    key('ArrowLeft');
    assert.equal(offset, 600);
    key(' ', 'keyup');
    assert.equal(document.querySelector('[data-tabcloser-revealed]'), null);
    assert.equal(messages.filter(m => m.type === 'xControlRevealStart').length, 1);
    assert.equal(messages.filter(m => m.type === 'xControlRevealEnd').length, 1);
  } finally { h.dom.window.close(); }
});

test('manually hiding one image during classification does not spread to its siblings', async () => {
  let finish;
  const key = '123|https://pbs.twimg.com/media/fixture.jpg';
  const h = await startCoordinator(controlFixture.replace('</article>', '<div id="sibling" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/safe.jpg"></div></article>'), {
    interactions: true, classify: message => message.url?.includes('fixture.jpg')
      ? new Promise(resolve => { finish = resolve; }) : { verdict: 'safe', reason: 'visual' },
  });
  try {
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { posts: [], media: [key] } });
    finish({ verdict: 'safe', reason: 'visual' });
    await flush(h.window);
    assert.equal(h.window.document.getElementById('controlled-image').dataset.tabcloserMediaReason, 'manual');
    assert.equal(h.window.document.getElementById('sibling').dataset.tabcloserMediaState, 'safe');
  } finally { h.dom.window.close(); }
});

test('releasing while a reveal request is in flight never exposes content after permission arrives', async () => {
  let grant;
  const messages = [];
  const h = await startCoordinator(controlFixture, { interactions: true,
    prepare(window) { Object.defineProperty(window.document, 'visibilityState', { value: 'visible' }); window.document.hasFocus = () => true; },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }),
    controlMessage(message) {
      messages.push(message);
      if (message.type === 'xControlRevealStart') return new Promise(resolve => { grant = resolve; });
      return { ok: true, posts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000 };
    },
  });
  try {
    h.window.document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const hold = [...h.window.document.querySelectorAll('button')].find(b => b.textContent === 'Hold to reveal');
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    h.window.document.dispatchEvent(new h.window.Event('pointerup', { bubbles: true }));
    grant({ ok: true, token: 'late', postId: '123', durationMs: 3000, deadline: Date.now() + 3000 });
    await flush(h.window, 3);
    assert.equal(h.window.document.querySelector('[data-tabcloser-revealed]'), null);
    assert.ok(messages.some(message => message.type === 'xControlRevealEnd' && message.token === 'late'));
  } finally { h.dom.window.close(); }
});

async function decideFixtureVideo(tweetId, classify, sensitivity) {
  const directSource = 'https://video.twimg.com/amplify_video/' + tweetId + '/vid/low.mp4?tag=14';
  const h = await directVideoHarness(tweetId, directSource, classify, sensitivity);
  await sendDirectVideoMetadata(h, tweetId, directSource);
  const root = h.window.document.getElementById('scored-video-root');
  return { h, root, state: root.dataset.tabcloserMediaState, verdict: directVideoVerdicts(h)[0] };
}

test('a frame over the cutoff hides the video as soon as a second look supports it', async () => {
  const { h, root, state, verdict } = await decideFixtureVideo('3055555555555555555', scoredFrameClassifier({ 3: 0.3, 10: 0.6, 17: 0.6 }));
  try {
    assert.equal(state, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(verdict.samplesChecked, 2, 'sampling stops once the verdict is clear');
    assert.equal(verdict.adultScore, 0.6);
  } finally { h.dom.window.close(); }
});

test('the thumbnail counts as one of the looks at a video', async () => {
  const { h, state, verdict } = await decideFixtureVideo('3177777777777777777', scoredFrameClassifier({ 10: 0.6 }, 0.3));
  try {
    assert.equal(state, 'protected');
    assert.equal(verdict.thumbnail, 0.3);
    assert.equal(verdict.samplesChecked, 2);
  } finally { h.dom.window.close(); }
});

test('one borderline frame among clean ones does not hide a video, after a full second pass', async () => {
  const { h, state, verdict } = await decideFixtureVideo('3166666666666666666', scoredFrameClassifier({ 3: 0.6 }));
  try {
    assert.equal(state, 'safe');
    assert.equal(verdict.samplesChecked, 6, 'a hit must exhaust the extra frames looking for support');
  } finally { h.dom.window.close(); }
});

test('Strict hides a video on one look over its cutoff', async () => {
  const { h, state, verdict } = await decideFixtureVideo('3166666666666666667', scoredFrameClassifier({ 3: 0.3 }), 'strict');
  try {
    assert.equal(state, 'protected');
    assert.equal(verdict.samplesChecked, 1);
  } finally { h.dom.window.close(); }
});

test('a suspicious base pass earns extra frames and catches a late explicit one', async () => {
  const { h, root, state, verdict } = await decideFixtureVideo('3066666666666666666', scoredFrameClassifier({ 3: 0.12, 10: 0.11, 17: 0.12, 6: 0.9 }));
  try {
    assert.equal(state, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    assert.equal(h.classificationMessages.filter(message => message.kind === 'frame').length, 4, 'one sure look settles it');
    assert.equal(verdict.samplesChecked, 4);
  } finally { h.dom.window.close(); }
});

function croppedVideoHarness(tweetId, directSource, videoWidth, videoHeight, classify) {
  return startCoordinator(
    '<article><a href="/example/status/' + tweetId + '/video/1">' +
      '<div id="cropped-video-root" data-testid="videoComponent">' +
        '<video poster="https://pbs.twimg.com/amplify_video_thumb/308888/img/poster.jpg"></video>' +
      '</div>' +
    '</a></article>',
    {
      url: 'https://x.com/example/status/' + tweetId,
      prepare(window) {
        const createElement = window.document.createElement.bind(window.document);
        window.document.createElement = function createElementWithVideoProbe(tagName, options) {
          const element = createElement(tagName, options);
          if (String(tagName).toLowerCase() === 'video') {
            configureFixtureVideo(window, element, directSource);
            Object.defineProperties(element, {
              videoWidth: { configurable: true, get: () => videoWidth },
              videoHeight: { configurable: true, get: () => videoHeight },
            });
          }
          return element;
        };
      },
      classify,
    },
  );
}

// Whole frames look suspicious, so their center is checked too
// and shows what the squashed frame missed.
function cropAwareClassifier(message) {
  if (message.kind === 'url') return { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
  return message.mediaKey.endsWith('|crop')
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.15 };
}

// Squashed frames read clearly innocent (below the crop gate); the crop pass
// must not run even though it would falsely protect.
function innocentSquashClassifier(message) {
  if (message.kind === 'url') return { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
  return message.mediaKey.endsWith('|crop')
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.84 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.02 };
}

test('a wide video frame is caught by the centered crop when the squashed frame misses', async () => {
  const tweetId = '3088888888888888888';
  const directSource = 'https://video.twimg.com/amplify_video/308888/vid/low.mp4?tag=14';
  const harness = await croppedVideoHarness(tweetId, directSource, 1280, 720, cropAwareClassifier);

  try {
    await sendDirectVideoMetadata(harness, tweetId, directSource);
    const root = harness.window.document.getElementById('cropped-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(root.dataset.tabcloserMediaReason, 'visual');
    const frameKeys = harness.classificationMessages
      .filter(message => message.kind === 'frame')
      .map(message => message.mediaKey);
    assert.ok(frameKeys.some(key => key.endsWith('|crop')), 'a wide frame must also be classified center-cropped');
    assert.equal(frameKeys.length, 2, 'the crop verdict must stop sampling at the first frame');
  } finally {
    harness.dom.window.close();
  }
});

test('a clearly innocent vertical video never reaches the crop pass that would falsely protect it', async () => {
  const tweetId = '3155555555555555555';
  const directSource = 'https://video.twimg.com/amplify_video/315555/vid/low.mp4?tag=14';
  const harness = await croppedVideoHarness(tweetId, directSource, 406, 720, innocentSquashClassifier);

  try {
    await sendDirectVideoMetadata(harness, tweetId, directSource);
    const root = harness.window.document.getElementById('cropped-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe',
      'innocent squash frames must release the video without consulting the crop');
    const frameKeys = harness.classificationMessages
      .filter(message => message.kind === 'frame')
      .map(message => message.mediaKey);
    assert.equal(frameKeys.some(key => key.endsWith('|crop')), false,
      'the crop gate must skip frames whose squashed score shows no suspicion');
    const [verdict] = directVideoVerdicts(harness);
    assert.equal(verdict.verdict, 'safe');
    assert.equal(verdict.frames.length, 3, 'per-frame scores must be logged for diagnosis');
    assert.ok(verdict.frames.every(frame => frame.crop === null));
  } finally {
    harness.dom.window.close();
  }
});

test('a square video never pays for a center-crop classification', async () => {
  const tweetId = '3099999999999999999';
  const directSource = 'https://video.twimg.com/amplify_video/309999/vid/low.mp4?tag=14';
  const harness = await croppedVideoHarness(tweetId, directSource, 720, 720, cropAwareClassifier);

  try {
    await sendDirectVideoMetadata(harness, tweetId, directSource);
    const root = harness.window.document.getElementById('cropped-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    const frameKeys = harness.classificationMessages
      .filter(message => message.kind === 'frame')
      .map(message => message.mediaKey);
    assert.equal(frameKeys.some(key => key.endsWith('|crop')), false,
      'square frames must skip the redundant crop');
    assert.equal(frameKeys.length, 6);
  } finally {
    harness.dom.window.close();
  }
});

test('a clean video keeps the original three-frame cost with no escalation', async () => {
  const tweetId = '3077777777777777777';
  const directSource = 'https://video.twimg.com/amplify_video/307777/vid/low.mp4?tag=14';
  const harness = await directVideoHarness(tweetId, directSource,
    scoredFrameClassifier({ 3: 0.02, 10: 0.02, 17: 0.02 }));

  try {
    await sendDirectVideoMetadata(harness, tweetId, directSource);
    const root = harness.window.document.getElementById('scored-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
    const frameCount = harness.classificationMessages.filter(message => message.kind === 'frame').length;
    assert.equal(frameCount, 3, 'clean videos must never pay for escalation frames');
    const [verdict] = directVideoVerdicts(harness);
    assert.equal(verdict.verdict, 'safe');
    assert.equal(verdict.samplesChecked, 3);
  } finally {
    harness.dom.window.close();
  }
});

test('the painting is picked to match the censored cell shape', async () => {
  function shapedHarness(width, height) {
    return startCoordinator(
      '<article><a id="shaped-host" href="/example/status/3133333333/photo/1">' +
        '<div id="shaped-root" data-testid="tweetPhoto">' +
          '<img src="https://pbs.twimg.com/media/shaped-fixture.jpg">' +
        '</div>' +
      '</a></article>',
      {
        sacredArt: true,
        prepare(window) {
          window.TabCloserSacredArt = [
            { file: 'wide-painting.jpg', aspect: 2.4 },
            { file: 'tall-painting.jpg', aspect: 0.6 },
            { file: 'square-painting.jpg', aspect: 1.0 },
          ];
          const host = window.document.getElementById('shaped-host');
          host.getBoundingClientRect = () => ({ width, height, top: 0, left: 0, right: width, bottom: height });
        },
        classify: () => ({ verdict: 'protect', reason: 'visual' }),
      },
    );
  }

  const tall = await shapedHarness(270, 480);
  try {
    await flush(tall.window, 16);
    const artwork = tall.window.document.querySelector('.tabcloser-overlay-artwork');
    assert.ok(artwork.style.backgroundImage.includes('tall-painting.jpg'),
      'a vertical cell must receive a tall painting');
  } finally {
    tall.dom.window.close();
  }

  const wide = await shapedHarness(480, 270);
  try {
    await flush(wide.window, 16);
    const artwork = wide.window.document.querySelector('.tabcloser-overlay-artwork');
    assert.ok(artwork.style.backgroundImage.includes('wide-painting.jpg'),
      'a horizontal cell must receive a wide painting');
  } finally {
    wide.dom.window.close();
  }
});

test('the painting renders as one blurred backdrop plus one contained copy, never a duplicate', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/3111111111/photo/1">' +
      '<div id="dup-root" data-testid="tweetPhoto">' +
        '<img src="https://pbs.twimg.com/media/dup-fixture.jpg">' +
      '</div>' +
    '</a></article>',
    { sacredArt: true, classify: () => ({ verdict: 'protect', reason: 'visual' }) },
  );

  try {
    await flush(harness.window, 16);
    const root = harness.window.document.getElementById('dup-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    const overlay = root.closest('a').querySelector('.tabcloser-media-overlay-art');
    assert.ok(overlay);
    assert.equal(overlay.style.backgroundImage, '',
      'the overlay itself must not carry an unblurred cover copy of the painting');
    const backdrop = overlay.querySelector('.tabcloser-overlay-backdrop');
    const artwork = overlay.querySelector('.tabcloser-overlay-artwork');
    assert.ok(backdrop, 'the blurred backdrop layer must exist');
    assert.ok(artwork, 'the contained artwork layer must exist');
    assert.ok(artwork.style.backgroundImage.includes('test-painting.jpg'));
    assert.equal(backdrop.style.backgroundImage, artwork.style.backgroundImage,
      'both layers must show the same painting');
  } finally {
    harness.dom.window.close();
  }
});

test('a painting is applied only after it decodes, never while partially loaded', async () => {
  const harness = await startCoordinator(
    '<article><a href="/example/status/3122222222/photo/1">' +
      '<div id="decode-root" data-testid="tweetPhoto">' +
        '<img src="https://pbs.twimg.com/media/decode-fixture.jpg">' +
      '</div>' +
    '</a></article>',
    {
      sacredArt: true,
      prepare(window) {
        window.__pendingArtImages = [];
        window.__artImageLoader = image => window.__pendingArtImages.push(image);
      },
      classify: () => ({ verdict: 'protect', reason: 'visual' }),
    },
  );

  try {
    await flush(harness.window, 16);
    const root = harness.window.document.getElementById('decode-root');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    const overlay = root.closest('a').querySelector('.tabcloser-media-overlay-art');
    const backdrop = overlay.querySelector('.tabcloser-overlay-backdrop');
    const artwork = overlay.querySelector('.tabcloser-overlay-artwork');
    assert.ok(artwork, 'the artwork layer mounts immediately as a dark shield');
    assert.equal(artwork.style.backgroundImage, '',
      'an undecoded painting must not be painted (progressive bands would flash)');
    assert.equal(backdrop.style.backgroundImage, '');
    assert.equal(harness.window.__pendingArtImages.length, 1, 'the painting must be preloaded exactly once');

    for (const image of harness.window.__pendingArtImages) {
      image.dispatchEvent(new harness.window.Event('load'));
    }
    await flush(harness.window, 8);
    assert.ok(artwork.style.backgroundImage.includes('test-painting.jpg'),
      'the painting must appear once decoding completes');
    assert.equal(backdrop.style.backgroundImage, artwork.style.backgroundImage);
  } finally {
    harness.dom.window.close();
  }
});

// Score patterns of harmless videos an earlier model flagged, mapped to the
// fixture's sample times. Frames nobody observed are filled in as clean.
for (const [id, scores] of Object.entries({
  '2102013906692530650': [0.111, 0.756],
  '2101878224376762506': [0.456, 0.326],
  '2102037342286495975': [0.156, 0.004, 0.039, 0.417],
  '2102167969014968675': [0.077, 0.099, 0.498],
  '2102168314189410343': [0.119, 0.248, 0.516],
})) {
  test('lenient video evidence does not block captured false-positive pattern ' + id, async () => {
    const source = 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4';
    const times = [3, 10, 17, 6, 13, 19];
    const h = await directVideoHarness(id, source, message => {
      const time = Number(message.mediaKey?.match(/\|t=([\d.]+)/)?.[1]);
      const adultScore = message.kind === 'url' ? 0.01 : scores[times.indexOf(time)] || 0.01;
      return { verdict: adultScore >= 0.75 ? 'protect' : 'safe', reason: 'visual', adultScore };
    }, 'lenient');
    try {
      await sendDirectVideoMetadata(h, id, source);
      assert.equal(h.window.document.getElementById('scored-video-root').dataset.tabcloserMediaState, 'safe');
      assert.equal(directVideoVerdicts(h)[0].samplesChecked, 6, 'ambiguous evidence earns a complete second pass');
    } finally { h.dom.window.close(); }
  });
}

test('exhausted allowance disables all reveal entry points and explains the daily limit', async () => {
  let requests = 0;
  const h = await startCoordinator(controlFixture, { interactions: true,
    prepare(w) { w.document.hasFocus = () => true; },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }),
    controlMessage(message) {
      if (message.type === 'xControlRevealStart') requests++;
      return { ok: true, posts: [], media: [], revealDailySec: 5, dailyMs: 0, postMs: 3000 };
    },
  });
  try {
    h.window.document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const hold = [...h.window.document.querySelectorAll('button')].find(b => b.textContent === 'Hold to reveal');
    assert.equal(hold.disabled, true);
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /Daily allowance used up/);
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    hold.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush(h.window, 3);
    assert.equal(requests, 0);
  } finally { h.dom.window.close(); }
});

test('Lenient hides a video when two whole-picture looks reach its cutoff', async () => {
  const { h, state, verdict } = await decideFixtureVideo('909090', scoredFrameClassifier({ 3: 0.8, 10: 0.75 }), 'lenient');
  try {
    assert.equal(state, 'protected');
    assert.equal(verdict.samplesChecked, 2);
  } finally { h.dom.window.close(); }
});

test('manual text is independent of media and remains hidden across protection changes, remounts, and reveal end', async () => {
  const h=await startCoordinator(controlFixture, { interactions:true, config:{},
    prepare(w) { w.document.hasFocus=()=>true; Object.defineProperty(w.document, 'visibilityState', { value:'visible' }); },
    controlMessage(m) { return m.type==='xControlRevealStart'
      ? {ok:true,token:'text-test',postId:'123',durationMs:150,deadline:Date.now()+150}
      : {ok:true,posts:[],texts:['123'],media:[],revealDailySec:5,dailyMs:5000,postMs:3000}; },
  });
  try {
    let text=h.window.document.querySelector('[data-testid="tweetText"]');
    assert.ok(text.hasAttribute('data-tabcloser-hidden-text'));
    assert.equal(h.window.document.getElementById('controlled-image').dataset.tabcloserMediaState,undefined);
    assert.equal(h.window.document.querySelector('article').dataset.tabcloserMediaState,undefined);
    h.window.document.querySelector('.tabcloser-manual-text-notice button').click();
    await flush(h.window,3);
    const hold=[...h.window.document.querySelectorAll('button')].find(b=>b.textContent==='Hold to reveal');
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown',{bubbles:true,button:0}));
    await flush(h.window,2);
    assert.ok(text.hasAttribute('data-tabcloser-text-revealed'));
    h.window.dispatchEvent(new h.window.Event('blur'));
    await flush(h.window,3);
    assert.equal(text.hasAttribute('data-tabcloser-text-revealed'),false);
    await h.sendContentMessage({type:'xProtectionChanged',xProtection:{}});
    assert.ok(text.hasAttribute('data-tabcloser-hidden-text'));
    h.window.document.body.innerHTML=controlFixture;
    await flush(h.window,60);
    text=h.window.document.querySelector('[data-testid="tweetText"]');
    assert.ok(text.hasAttribute('data-tabcloser-hidden-text'));
    await h.sendContentMessage({type:'xControlsChanged',snapshot:{posts:[],texts:[],media:[]}});
    assert.equal(text.hasAttribute('data-tabcloser-hidden-text'),false);
    assert.equal(h.window.document.querySelector('.tabcloser-manual-text-notice'),null);
  } finally { h.dom.window.close(); }
});

test('blur is the default cover: no painting, and a click on the media explains instead of enlarging', async () => {
  const h = await startCoordinator(controlFixture, { interactions: true,
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }) });
  try {
    const root = h.window.document.querySelector('#controlled-image');
    const overlay = root.closest('a').querySelector('.tabcloser-media-overlay');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(overlay.classList.contains('tabcloser-media-overlay-blur'));
    assert.equal(overlay.querySelector('.tabcloser-overlay-artwork'), null, 'blur mode never paints artwork');
    assert.match(overlay.textContent, /Sensitive media hidden/);
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    overlay.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, 'X must not open its photo modal');
    assert.equal(h.window.document.querySelector('.tabcloser-lightbox'), null);
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /image.*0\.83/);
  } finally { h.dom.window.close(); }
});

test('switching sacred art redraws covers in place without classifying again', async () => {
  const config = { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } };
  const h = await startCoordinator(controlFixture, { config, interactions: true,
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }) });
  try {
    const root = h.window.document.querySelector('#controlled-image');
    const host = root.closest('a');
    const checks = h.classificationMessages.length;
    await h.sendContentMessage({ type: 'xProtectionChanged', xProtection: { ...config, sacredArt: true } });
    assert.ok(host.querySelector('.tabcloser-media-overlay-art .tabcloser-overlay-artwork'));
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.ok(host.querySelector('.tabcloser-media-actions button'), '"Why hidden?" survives the redraw');
    await h.sendContentMessage({ type: 'xProtectionChanged', xProtection: { ...config, sacredArt: false } });
    assert.ok(host.querySelector('.tabcloser-media-overlay-blur'));
    assert.equal(host.querySelector('.tabcloser-overlay-artwork'), null);
    assert.equal(h.classificationMessages.length, checks, 'a presentation change keeps every verdict');
  } finally { h.dom.window.close(); }
});

test('link-preview images are classified and covered as their own cells, never the whole card', async () => {
  const h = await startCoordinator(`
    <article><a href="/example/status/555"><time>1h</time></a>
      <div data-testid="card.wrapper"><a href="https://t.co/abc">
        <div id="card-media" data-testid="card.layoutLarge.media"><img src="https://pbs.twimg.com/card_img/1/preview.jpg"></div>
        <div id="card-text">example.com · Article title</div>
      </a></div>
    </article>`, {
    url: 'https://x.com/home',
    classify: message => message.mediaKey.includes('card_img') ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 } : { verdict: 'safe', reason: 'visual' },
  });
  try {
    const media = h.window.document.getElementById('card-media');
    assert.equal(media.dataset.tabcloserMediaState, 'protected');
    assert.ok(h.classificationMessages.some(message => message.url?.includes('/card_img/')));
    assert.equal(h.window.document.getElementById('card-text').closest('[data-tabcloser-media-state]'), null, 'card text stays readable');
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    media.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, 'a covered preview cannot open its link');
  } finally { h.dom.window.close(); }
});

const quotedGifFixture = (outerMedia = '') => `
  <article id="outer"><a href="/outer/status/700"><time>1h</time></a>
    <div data-testid="tweetText">Outer text</div>${outerMedia}
    <div role="link" id="quote-card">
      <a href="/quoted/status/701"><time>Oct 1</time></a>
      <div data-testid="tweetText">Quoted text</div>
      <div id="gif-thumb" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/tweet_video_thumb/GABC.jpg"></div>
    </div>
    <button id="like" data-testid="like">Like</button>
  </article>`;

function quotedGifHarness(html, classify) {
  return startCoordinator(html, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, blockLike: true, replaceText: true },
    prepare(window) {
      window.TabCloserQuotes = [{ text: 'Test quote', author: 'Test Author' }];
      probeFixture(window, 'https://video.twimg.com/tweet_video/GABC.mp4');
    },
    classify,
  });
}

test('a quoted GIF thumbnail is a video thumbnail: its frames can release a false positive', async () => {
  const h = await quotedGifHarness(quotedGifFixture(), message => message.kind === 'url'
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.74 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.01 });
  try {
    const thumb = h.window.document.getElementById('gif-thumb');
    assert.equal(thumb.dataset.tabcloserMediaState, 'protected', 'without a video source the thumbnail stays covered');
    assert.equal(h.window.TabCloserXCoordinator.decisionFor(thumb).source, 'video thumbnail');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 701: 'https://video.twimg.com/tweet_video/GABC.mp4' } } });
    await flush(h.window, 24);
    assert.equal(thumb.dataset.tabcloserMediaState, 'safe', 'safe GIF frames overrule the thumbnail, as in the detail view');
    assert.ok(h.classificationMessages.some(message => message.kind === 'frame'));
    assert.equal(h.window.document.querySelector('#quote-card [data-testid="tweetText"]').hasAttribute('data-tabcloser-hidden-text'), false);
  } finally { h.dom.window.close(); }
});

test('a censored quoted card never blocks liking the post that quotes it; the post\'s own media does', async () => {
  const h = await quotedGifHarness(quotedGifFixture(), () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }));
  try {
    const outer = h.window.document.getElementById('outer');
    assert.equal(h.window.document.getElementById('gif-thumb').dataset.tabcloserMediaState, 'protected');
    assert.equal(outer.hasAttribute('data-tabcloser-like-blocked'), false);
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    h.window.document.getElementById('like').dispatchEvent(click);
    assert.equal(click.defaultPrevented, false, 'liking the quoting post stays possible');
  } finally { h.dom.window.close(); }
  const own = await quotedGifHarness(quotedGifFixture('<a href="/outer/status/700/photo/1"><div id="own" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/own.jpg"></div></a>'),
    () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }));
  try {
    assert.ok(own.window.document.getElementById('outer').hasAttribute('data-tabcloser-like-blocked'));
    const click = new own.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    own.window.document.getElementById('like').dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, 'the post\'s own hidden media still blocks likes');
  } finally { own.dom.window.close(); }
});

test('closing "Why hidden?" returns focus to its button without scrolling back to the post', async () => {
  const focusCalls = [];
  const h = await startCoordinator(controlFixture, { interactions: true,
    prepare(window) {
      const focus = window.HTMLElement.prototype.focus;
      window.HTMLElement.prototype.focus = function recordFocus(options) { focusCalls.push({ element: this, options }); return focus.call(this, options); };
    },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }) });
  try {
    const whyHidden = h.window.document.querySelector('.tabcloser-media-actions button');
    whyHidden.click();
    const close = [...h.window.document.querySelectorAll('.tabcloser-control-panel button')].find(button => button.textContent === 'Close');
    focusCalls.length = 0;
    close.click();
    assert.equal(h.window.document.querySelector('.tabcloser-control-panel'), null);
    const restore = focusCalls.find(call => call.element === whyHidden);
    assert.ok(restore, 'focus returns to the opener for keyboard users');
    assert.equal(restore.options?.preventScroll, true, 'the page must not jump back to the post');
  } finally { h.dom.window.close(); }
});

test('a video is probed with the source matched to its own poster, not its post', async () => {
  const tweetId = '777001';
  const posterSource = 'https://video.twimg.com/amplify_video/2/vid/b.mp4';
  const h = await directVideoHarness(tweetId, posterSource, message => message.kind === 'url'
    ? { verdict: 'protect', reason: 'visual', adultScore: 0.74 }
    : { verdict: 'safe', reason: 'visual', adultScore: 0.01 });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: {},
      videoSourcesByPoster: { 'https://pbs.twimg.com/amplify_video_thumb/305555/img/poster.jpg': { url: posterSource, tweetId } } } });
    await flush(h.window, 24);
    const root = h.window.document.getElementById('scored-video-root');
    assert.equal(root.dataset.tabcloserMediaState, 'safe', 'safe frames of its own video release it');
    assert.ok(h.classificationMessages.some(message => message.kind === 'frame' && message.mediaKey.includes('/2/vid/b.mp4')));
  } finally { h.dom.window.close(); }
});

test('labels-only mode protects a media-search tile when its label arrives late', async () => {
  const h = await startCoordinator('<main><a id="tile" href="/a/status/123"><img src="https://pbs.twimg.com/media/tile.jpg"></a></main>', {
    config: { labeled: { enabled: true }, model: { enabled: false } },
  });
  try {
    const tile = h.window.document.getElementById('tile');
    assert.equal(tile.dataset.tabcloserMediaState, undefined, 'unlabeled tiles stay untouched');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['123'] } });
    assert.equal(tile.dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

test('a quote returns when X redraws only the hidden post\'s text', async () => {
  const h = await startCoordinator(controlFixture, {
    config: { labeled: { enabled: true }, model: { enabled: true }, replaceText: true },
    prepare(window) { window.TabCloserQuotes = [{ text: 'Test quote', author: 'Test Author' }]; },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
  });
  try {
    const document = h.window.document;
    const oldText = document.querySelector('[data-testid="tweetText"]');
    assert.equal(oldText.dataset.tabcloserQuoted, 'yes');
    const fresh = document.createElement('div');
    fresh.setAttribute('data-testid', 'tweetText');
    fresh.textContent = 'Original text';
    oldText.replaceWith(fresh);
    await flush(h.window, 12);
    assert.equal(fresh.dataset.tabcloserQuoted, 'yes', 'the redrawn text is hidden again');
    assert.equal(document.querySelectorAll('.tabcloser-quote').length, 1, 'no duplicate or orphaned quote');
  } finally { h.dom.window.close(); }
});

test('media that is flagged and also hidden by hand keeps the quote of its post, and no quote stays without its text', async () => {
  const key = '123|https://pbs.twimg.com/media/fixture.jpg';
  const controls = { ok: true, posts: [], texts: [], media: [], revealDailySec: 0 };
  for (const labelled of [true, false]) {
    const h = await startCoordinator(controlFixture, {
      config: { labeled: { enabled: true }, model: { enabled: true }, replaceText: true }, interactions: true,
      prepare(window) { window.TabCloserQuotes = [{ text: 'Test quote', author: 'Test Author' }]; },
      controlMessage: () => controls,
      classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
    });
    try {
      const document = h.window.document;
      const text = () => document.querySelector('[data-testid="tweetText"]');
      const quotes = () => [...document.querySelectorAll('.tabcloser-quote')].map(quote => quote.previousElementSibling === text());
      if (labelled) await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['123'] } });
      assert.equal(text().dataset.tabcloserQuoted, 'yes');
      await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, media: [key] } });
      assert.equal(document.getElementById('controlled-image').dataset.tabcloserMediaReason, 'manual');
      const fresh = document.createElement('div');
      fresh.setAttribute('data-testid', 'tweetText');
      fresh.textContent = 'Original text';
      text().replaceWith(fresh);
      await flush(h.window, 12);
      assert.deepEqual(quotes(), labelled ? [true] : [], labelled ? 'X’s own label still hides the text' : 'a photo hidden by hand leaves the text alone');
      await h.sendContentMessage({ type: 'xProtectionChanged', xProtection: { labeled: { enabled: false }, model: { enabled: false }, replaceText: true } });
      await flush(h.window, 12);
      assert.equal(document.getElementById('controlled-image').dataset.tabcloserMediaReason, 'manual');
      assert.deepEqual(quotes(), [], 'with the level Off the label hides nothing');
    } finally { h.dom.window.close(); }
  }
});

test('pending media removed before reaching the viewport is unregistered from the observer', async () => {
  const unobserved = [];
  const h = await startCoordinator(controlFixture, {
    prepare(window) {
      window.IntersectionObserver = class { observe() {} unobserve(target) { unobserved.push(target); } disconnect() {} };
    },
  });
  try {
    const root = h.window.document.getElementById('controlled-image');
    assert.equal(root.dataset.tabcloserMediaState, 'pending');
    root.closest('article').remove();
    h.window.document.body.appendChild(h.window.document.createElement('div'));
    await flush(h.window, 6);
    assert.ok(unobserved.includes(root));
  } finally { h.dom.window.close(); }
});

test('the painting viewer is a labelled dialog with a focused Close button', async () => {
  const h = await startCoordinator(controlFixture, { sacredArt: true, classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }) });
  try {
    const root = h.window.document.getElementById('controlled-image');
    root.closest('a').querySelector('.tabcloser-media-overlay').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    const viewer = h.window.document.querySelector('.tabcloser-lightbox');
    assert.equal(viewer.getAttribute('role'), 'dialog');
    assert.ok(viewer.getAttribute('aria-label'));
    const close = viewer.querySelector('.tabcloser-lightbox-close');
    assert.equal(h.window.document.activeElement, close);
    close.click();
    assert.equal(h.window.document.querySelector('.tabcloser-lightbox'), null);
  } finally { h.dom.window.close(); }
});

test('a manual text hide follows a post into a reused element', async () => {
  const h = await startCoordinator(controlFixture, { interactions: true,
    config: { labeled: { enabled: false }, model: { enabled: false } },
    controlMessage: () => ({ ok: true, posts: [], texts: ['999'], media: [], revealDailySec: 0 }) });
  try {
    const text = h.window.document.querySelector('[data-testid="tweetText"]');
    assert.equal(text.hasAttribute('data-tabcloser-hidden-text'), false);
    for (const link of h.window.document.querySelectorAll('a[href*="/status/123"]')) link.setAttribute('href', link.getAttribute('href').replace('123', '999'));
    await new Promise(resolve => h.window.setTimeout(resolve, 120));
    assert.ok(text.hasAttribute('data-tabcloser-hidden-text'), 'X reused the element for the hidden post');
  } finally { h.dom.window.close(); }
});

// X builds a post anew when one comes back to the timeline, say.
test('what was hidden by hand is hidden again at once when X puts its post in again', async () => {
  const post = '<article id="post"><a href="/a/status/503"><time>1h</time></a><div id="words" lang="en" dir="auto">Some words</div>' +
    '<a href="/a/status/503/photo/1"><div id="picture"><img src="https://pbs.twimg.com/media/Garden?format=jpg&name=small"></div></a></article>';
  for (const on of [false, true]) {
    const h = await startCoordinator('<main>' + post + '</main>', { interactions: true, url: 'https://x.com/home',
      config: { labeled: { enabled: on }, model: { enabled: on } },
      controlMessage: () => ({ ok: true, posts: [], texts: ['503'], media: ['503|https://pbs.twimg.com/media/Garden'], revealDailySec: 0 }) });
    try {
      const { document } = h.window;
      const hidden = () => [document.getElementById('words').hasAttribute('data-tabcloser-hidden-text'),
        document.querySelector('#picture img').closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaReason];
      assert.deepEqual(hidden(), [true, 'manual']);
      for (let time = 0; time < 3; time += 1) {
        document.querySelector('main').innerHTML = post;
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        assert.deepEqual(hidden(), [true, 'manual'], 'protection ' + on + ', before it is painted');
      }
      const settled = async () => {
        await new Promise(resolve => h.window.setTimeout(resolve, 120));
        return ['.tabcloser-manual-text-notice', '.tabcloser-media-overlay', '[data-tabcloser-hidden-text]'].map(selector => document.querySelectorAll(selector).length);
      };
      assert.deepEqual(await settled(), [1, 1, 1]);
      document.querySelector('main').innerHTML = post;
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ok: true, posts: [], texts: [], media: [], revealDailySec: 0 } });
      assert.deepEqual(await settled(), [0, 0, 0], 'protection ' + on + ', taken back right after X put the post in');
    } finally { h.dom.window.close(); }
  }
});

test('posts without anything hidden by hand are not searched for it at each change', async () => {
  const address = name => metadata.normalizeMediaUrl(stillAddress(name));
  const controls = { ok: true, posts: ['348'], texts: ['349'], media: ['350|' + address('GardenC'), '351|' + address('GardenD')], revealDailySec: 0 };
  const others = Array.from({ length: 12 }, (_, index) => barePost(String(360 + index), 'GardenE' + index, 'GardenF' + index)).join('');
  const h = await startCoordinator('<main>' + others + '</main>', { interactions: true, url: 'https://x.com/home',
    config: { labeled: { enabled: false }, model: { enabled: false } }, controlMessage: () => controls });
  try {
    const { document, Element } = h.window;
    const main = document.querySelector('main');
    const { closest, querySelector, querySelectorAll } = Element.prototype;
    let calls = 0;
    for (const [name, own] of Object.entries({ closest, querySelector, querySelectorAll })) Element.prototype[name] = function counted(selector) { calls += 1; return own.call(this, selector); };
    for (const article of [...main.children].slice(0, 10)) {
      article.firstElementChild.append(document.createElement('span'));
      await new Promise(resolve => h.window.setTimeout(resolve, 60));
    }
    assert.ok(calls <= 10 * 15, calls + ' calls for ten counters');
    // What belongs to a post with something hidden is found wherever the post is told:
    // by its wrapper, a quoted frame, a link of its own, or the page's address.
    const painted = async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); };
    const reason = name => [...document.querySelectorAll('main img')].find(image => image.getAttribute('src') === stillAddress(name))
      .closest('[data-tabcloser-media-state="protected"]')?.dataset.tabcloserMediaReason;
    main.insertAdjacentHTML('beforeend', barePost('348', 'GardenA'));
    const quote = '<div role="link" data-href="/q/status/350"><article>' + bareMedium('350', 'GardenC', 1) + '</article></div>';
    main.insertAdjacentHTML('beforeend', barePost('352', 'GardenB').replace('<div class="attached">', quote + '<div class="attached">'));
    main.insertAdjacentHTML('beforeend', '<div><article><div lang="en" dir="auto">Words to hide</div><a href="/u/status/349"><time>1h</time></a></article></div>');
    await painted();
    assert.equal(reason('GardenA'), 'manual');
    assert.equal(reason('GardenC'), 'manual');
    assert.equal(reason('GardenB'), undefined);
    assert.equal(main.lastElementChild.querySelector('[lang]').hasAttribute('data-tabcloser-hidden-text'), true);
    h.window.history.pushState({}, '', '/u/status/351');
    main.insertAdjacentHTML('beforeend', '<div><article><div class="attached"><div class="cell"><img src="' + stillAddress('GardenD') + '"></div></div></article></div>');
    await painted();
    assert.equal(reason('GardenD'), 'manual');
  } finally { h.dom.window.close(); }
});

test('media hidden by hand stays hidden when X adds a player or a photo beside it, also with protection off', async () => {
  const controls = media => ({ ok: true, posts: [], texts: [], media, revealDailySec: 0 });
  const player = poster => '<video src="blob:https://x.com/1"' + (poster ? ' poster="' + stillAddress('7') + '"' : '') + '></video>';
  for (const [name, names, hidden, add, later] of [
    ['its player, with the poster a moment later', ['7'], '7', box => box.insertAdjacentHTML('afterbegin', player()), box => box.querySelector('video').setAttribute('poster', stillAddress('7'))],
    ['a second photo', ['GardenA'], 'GardenA', box => box.insertAdjacentHTML('beforeend', bareMedium('346', 'GardenB', 2)), () => {}],
  ]) {
    const still = /^\d/.test(hidden);
    const post = barePost('346', ...names).replace(/<video[^>]*><\/video>/, '');
    const h = await startCoordinator('<main>' + post + '</main>', { interactions: true, url: 'https://x.com/home',
      config: { labeled: { enabled: false }, model: { enabled: false } }, controlMessage: () => controls(['346|' + metadata.normalizeMediaUrl(stillAddress(hidden))]) });
    try {
      const { document } = h.window;
      const reason = () => [...document.querySelectorAll('main img')].find(image => image.getAttribute('src') === stillAddress(hidden))
        .closest('[data-tabcloser-media-state="protected"]')?.dataset.tabcloserMediaReason;
      const painted = async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); };
      assert.equal(reason(), 'manual');
      const box = document.querySelector(still ? '.player' : '.attached');
      add(box);
      await painted();
      assert.equal(reason(), 'manual', name + ': before it is painted');
      later(box);
      await painted();
      assert.equal(reason(), 'manual', name + ': afterwards');
      await new Promise(resolve => h.window.setTimeout(resolve, 120));
      await h.sendContentMessage({ type: 'xControlsChanged', snapshot: controls([]) });
      await flush(h.window, 12);
      assert.equal(document.querySelector('[data-tabcloser-media-state="protected"], .tabcloser-media-overlay, [data-tabcloser-overlay-host]'), null, name + ': shown again when the hide is removed');
    } finally { h.dom.window.close(); }
  }
});

test('a player in a post with media hidden by hand is hidden until its poster tells which video it is', async () => {
  const controls = { ok: true, posts: [], texts: [], media: ['347|' + metadata.normalizeMediaUrl(stillAddress('7'))], revealDailySec: 0 };
  const levels = { off: { labeled: { enabled: false }, model: { enabled: false } }, 'labels only': { labeled: { enabled: true }, model: { enabled: false } }, full: undefined };
  for (const [level, config] of Object.entries(levels)) for (const [poster, soon, expected] of [['7', true, 'manual'], ['8', true, undefined], ['8', false, undefined]]) {
    const name = level + ', ' + (expected ? 'the hidden one' : 'another one') + (soon ? ' at once' : ' later');
    const h = await startCoordinator('<main>' + barePost('347', '7').replace(/<video[^>]*><\/video>/, '') + '</main>', { ...bareOptions, interactions: true, ...(config ? { config } : {}), controlMessage: () => controls });
    try {
      const { document } = h.window;
      const reason = () => document.querySelector('video').closest('[data-tabcloser-media-state="protected"]')?.dataset.tabcloserMediaReason;
      const wait = ms => new Promise(resolve => h.window.setTimeout(resolve, ms));
      document.querySelector('.player').insertAdjacentHTML('afterbegin', '<div><video src="blob:https://x.com/1"></video></div>');
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      assert.equal(reason(), 'manual', name + ': before it is painted');
      if (!soon) await wait(120);
      document.querySelector('video').setAttribute('poster', stillAddress(poster));
      await wait(120);
      await flush(h.window, 12);
      assert.equal(reason(), expected, name);
    } finally { h.dom.window.close(); }
  }
});

const twoPosts = `
  <article><a href="/a/status/501"><time>1h</time></a><a href="/a/status/501/photo/1"><div id="first" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/first.jpg"></div></a></article>
  <article><a href="/b/status/502"><time>1h</time></a><a href="/b/status/502/photo/1"><div id="second" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/second.jpg"></div></a></article>`;
const credited = [
  { file: 'met-the-annunciation-1.jpg', aspect: 1, title: 'The Annunciation', artist: 'Botticelli', date: 'ca. 1490', museum: 'The Metropolitan Museum of Art', url: 'https://www.metmuseum.org/art/collection/search/1' },
  { file: 'cma-the-nativity-2.jpg', aspect: 1, title: 'The Nativity', artist: 'Unknown artist', date: 'c. 1500', museum: 'The Cleveland Museum of Art', url: 'https://clevelandart.org/art/2' },
];

test('two posts on screen never share a painting, and a remounted post keeps its own', async () => {
  const h = await startCoordinator(twoPosts, { sacredArt: true,
    prepare(window) { window.TabCloserSacredArt = credited; },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }) });
  try {
    const document = h.window.document;
    const art = id => document.getElementById(id).closest('a').querySelector('.tabcloser-media-overlay').dataset.tabcloserArt;
    const first = art('first');
    assert.ok(first && art('second'));
    assert.notEqual(first, art('second'), 'visible posts get different paintings');
    const article = document.getElementById('first').closest('article');
    const clone = article.cloneNode(true);
    clone.querySelectorAll('.tabcloser-media-overlay').forEach(node => node.remove());
    clone.querySelectorAll('[data-tabcloser-media-state]').forEach(node => node.removeAttribute('data-tabcloser-media-state'));
    article.replaceWith(clone);
    await flush(h.window, 12);
    assert.equal(art('first'), first, 'X remounting a post does not change its painting');
  } finally { h.dom.window.close(); }
});

test('the painting viewer credits the work and links to its museum', async () => {
  const h = await startCoordinator(controlFixture, { sacredArt: true,
    prepare(window) { window.TabCloserSacredArt = [credited[0]]; },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }) });
  try {
    h.window.document.getElementById('controlled-image').closest('a').querySelector('.tabcloser-media-overlay')
      .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    const caption = h.window.document.querySelector('.tabcloser-lightbox-caption');
    assert.match(caption.textContent, /The Annunciation — Botticelli, ca\. 1490 · The Metropolitan Museum of Art/);
    assert.equal(caption.querySelector('a').getAttribute('href'), 'https://www.metmuseum.org/art/collection/search/1');
    assert.equal(h.window.document.querySelector('.tabcloser-lightbox img').alt, 'The Annunciation, Botticelli');
  } finally { h.dom.window.close(); }
});

const borderlineVerdict = { verdict: 'protect', reason: 'visual', adultScore: 0.6, scores: { NSFL: 0, NSFW: 0.6, SFW: 0.4 } };

test('“Not sensitive” marks: two-step request, hidden while pending, released once active, re-covered on removal', async () => {
  const key = '123|https://pbs.twimg.com/media/fixture.jpg';
  const messages = [];
  const controls = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 2, safeMarksLeft: 2 };
  const h = await startCoordinator(controlFixture, { interactions: true, classify: () => borderlineVerdict,
    controlMessage(message) {
      messages.push(message);
      if (message.type !== 'xControlMarkSafe') return controls;
      const activeAt = Date.now() + 86400000;
      return { ...controls, activeAt, safeMarksLeft: 1, safeMarks: [{ key, active: false, activeAt }] };
    },
  });
  const image = () => h.window.document.getElementById('controlled-image');
  const findButton = label => [...h.window.document.querySelectorAll('button')].find(b => b.textContent === label);
  try {
    assert.equal(image().dataset.tabcloserMediaState, 'protected');
    h.window.document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const mark = findButton('Mark not sensitive…');
    assert.ok(mark, 'Why hidden? offers a mark for a borderline classifier image');
    mark.click();
    assert.equal(messages.some(message => message.type === 'xControlMarkSafe'), false, 'the first click only asks');
    mark.click();
    await flush(h.window, 3);
    const sent = messages.find(message => message.type === 'xControlMarkSafe');
    assert.equal(sent.key, key.replace(/\.jpg$/, ''), 'image keys carry no file extension');
    assert.equal(sent.url, 'https://pbs.twimg.com/media/fixture.jpg');
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /will show from/);
    assert.equal(image().dataset.tabcloserMediaState, 'protected', 'a pending mark keeps the image hidden');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [{ key, active: true, activeAt: 1 }] } });
    await flush(h.window);
    assert.equal(image().dataset.tabcloserMediaState, 'safe', 'an active mark releases the image');
    assert.equal(image().dataset.tabcloserMediaReason, 'marked');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [] } });
    await flush(h.window);
    assert.equal(image().dataset.tabcloserMediaState, 'protected', 'removing the mark brings the cover back');
  } finally { h.dom.window.close(); }
});

test('“Not sensitive” marks are not offered for confident detections, X labels, or when off under a lock', async () => {
  const panelText = async h => {
    h.window.document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    return h.window.document.querySelector('.tabcloser-control-panel').textContent;
  };
  const allowed = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 2, safeMarksLeft: 2 };
  const confident = await startCoordinator(controlFixture, { interactions: true, controlMessage: () => allowed,
    classify: () => ({ ...borderlineVerdict, adultScore: 0.95, scores: { NSFL: 0, NSFW: 0.95, SFW: 0.05 } }) });
  try {
    const text = await panelText(confident);
    assert.match(text, /too confident/);
    assert.equal(text.includes('Mark not sensitive'), false);
  } finally { confident.dom.window.close(); }
  const offLocked = await startCoordinator(controlFixture, { interactions: true, classify: () => borderlineVerdict,
    controlMessage: () => ({ ...allowed, safeMarksPerDay: 0, safeMarksLeft: 0, allowanceLocked: true, allowanceLockUntil: Date.now() + 86400000 }) });
  try {
    const text = await panelText(offLocked);
    assert.match(text, /marks are off, and a lock keeps them off until/, 'explains why marking is unavailable');
    assert.equal(text.includes('Mark not sensitive'), false);
  } finally { offLocked.dom.window.close(); }
  const labelled = await startCoordinator(controlFixture.replace('<img src=', '<span>Warning: Nudity</span><img src='), {
    interactions: true, controlMessage: () => allowed, classify: () => borderlineVerdict });
  try {
    assert.equal(labelled.window.document.querySelector('[data-tabcloser-media-state="protected"]').dataset.tabcloserMediaReason, 'metadata');
    assert.equal((await panelText(labelled)).includes('Not sensitive?'), false, 'X labels cannot be marked');
  } finally { labelled.dom.window.close(); }
});

const twoPhotoPost = '<article><a href="/example/status/200"><time>1h</time></a><div data-testid="tweetText">Two photos</div>' +
  '<a href="/example/status/200/photo/1"><div id="photo-a" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/aaa.jpg"></div></a>' +
  '<a href="/example/status/200/photo/2"><div id="photo-b" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/bbb.jpg"></div></a></article>';
const groupConfig = { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, groupMedia: true };

test('with "hide all of a post’s media" on, a safe photo waits for its sibling and is hidden with it', async () => {
  let finishA;
  const h = await startCoordinator(twoPhotoPost, { config: groupConfig, interactions: true,
    classify: message => message.url?.includes('aaa') ? new Promise(resolve => { finishA = resolve; }) : { verdict: 'safe', reason: 'visual' } });
  const state = id => h.window.document.getElementById(id).dataset;
  try {
    assert.equal(state('photo-b').tabcloserMediaState, 'pending', 'a safe photo never shows while its sibling is unchecked');
    finishA(borderlineVerdict);
    await flush(h.window, 12);
    assert.equal(state('photo-a').tabcloserMediaReason, 'visual');
    assert.equal(state('photo-b').tabcloserMediaState, 'protected');
    assert.equal(state('photo-b').tabcloserMediaReason, 'group');
    h.window.document.getElementById('photo-b').closest('a').querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /Another image or video in this post was hidden/);
  } finally { h.dom.window.close(); }
});

test('a post seen again waits as a whole too: what is remembered as safe is covered, then shown with the rest', async () => {
  let finishA;
  const h = await startCoordinator('<main>' + twoPhotoPost.replaceAll('photo-', 'first-') + '</main>', { config: groupConfig, prepare: hurry,
    classify: message => (/aaa/.test(message.url) ? new Promise(resolve => { finishA = () => resolve({ verdict: 'protect', reason: 'error' }); }) : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }) });
  const state = id => h.window.document.getElementById(id).dataset.tabcloserMediaState;
  const failEveryTry = async () => {
    for (let tries = 0; tries < 3; tries += 1) { finishA(); await new Promise(resolve => { setTimeout(resolve, 100); }); }
    await new Promise(resolve => { setTimeout(resolve, 600); });
  };
  try {
    const main = h.window.document.querySelector('main');
    await failEveryTry(); // Its first photo can not be checked, so only the second is remembered.
    assert.equal(state('first-b'), 'safe');
    main.innerHTML = twoPhotoPost;
    await flush(h.window, 12);
    assert.equal(state('photo-b'), 'pending');
    assert.ok(h.window.document.getElementById('photo-b').closest('a').querySelector('.tabcloser-media-overlay'));
    await failEveryTry();
    assert.equal(state('photo-b'), 'safe');
  } finally { h.dom.window.close(); }
});

test('with the option off, or when every photo is safe, each photo keeps its own verdict', async () => {
  const off = await startCoordinator(twoPhotoPost, {
    classify: message => message.url?.includes('aaa') ? borderlineVerdict : { verdict: 'safe', reason: 'visual' } });
  try {
    await flush(off.window, 12);
    assert.equal(off.window.document.getElementById('photo-a').dataset.tabcloserMediaState, 'protected');
    assert.equal(off.window.document.getElementById('photo-b').dataset.tabcloserMediaState, 'safe');
  } finally { off.dom.window.close(); }
  const safe = await startCoordinator(twoPhotoPost, { config: groupConfig });
  try {
    await flush(safe.window, 12);
    assert.equal(safe.window.document.getElementById('photo-a').dataset.tabcloserMediaState, 'safe');
    assert.equal(safe.window.document.getElementById('photo-b').dataset.tabcloserMediaState, 'safe');
  } finally { safe.dom.window.close(); }
});

test('a hidden quoted photo does not hide the media of the post that quotes it', async () => {
  const html = '<article><a href="/outer/status/300"><time>1h</time></a><div data-testid="tweetText">Look</div>' +
    '<a href="/outer/status/300/photo/1"><div id="outer-photo" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/outer.jpg"></div></a>' +
    '<div role="link"><a href="/inner/status/301"><time>2h</time></a>' +
    '<a href="/inner/status/301/photo/1"><div id="inner-photo" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/inner.jpg"></div></a></div></article>';
  const h = await startCoordinator(html, { config: groupConfig,
    classify: message => message.url?.includes('inner') ? borderlineVerdict : { verdict: 'safe', reason: 'visual' } });
  try {
    await flush(h.window, 12);
    assert.equal(h.window.document.getElementById('inner-photo').dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.document.getElementById('outer-photo').dataset.tabcloserMediaState, 'safe');
  } finally { h.dom.window.close(); }
});

test('when the photo that hid its post is marked not sensitive, the others are checked again on their own', async () => {
  const controls = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 1, safeMarksLeft: 1 };
  const h = await startCoordinator(twoPhotoPost, { config: groupConfig, interactions: true, controlMessage: () => controls,
    classify: message => message.url?.includes('aaa') ? borderlineVerdict : { verdict: 'safe', reason: 'visual' } });
  const state = id => h.window.document.getElementById(id).dataset;
  try {
    await flush(h.window, 12);
    assert.equal(state('photo-b').tabcloserMediaReason, 'group');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls,
      safeMarks: [{ key: '200|https://pbs.twimg.com/media/aaa.jpg', active: true, activeAt: 1 }] } });
    await flush(h.window, 12);
    assert.equal(state('photo-a').tabcloserMediaState, 'safe');
    assert.equal(state('photo-a').tabcloserMediaReason, 'marked');
    assert.equal(state('photo-b').tabcloserMediaState, 'safe', 'the sibling is released after its own check');
  } finally { h.dom.window.close(); }
});

test('a video hidden by the classifier can be marked, is released once the mark takes effect, and is covered again on removal', async () => {
  const posterUrl = 'https://pbs.twimg.com/amplify_video_thumb/400/img/poster.jpg';
  const key = '400|' + posterUrl;
  const source = 'https://video.twimg.com/amplify_video/400/vid/a.mp4';
  const html = '<article><a href="/example/status/400"><time>1h</time></a><div data-testid="tweetText">Clip</div>' +
    '<a href="/example/status/400/video/1"><div id="video-root" data-testid="videoComponent"><video poster="' + posterUrl + '" src="blob:https://x.com/v"></video></div></a></article>';
  const messages = [];
  const controls = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 2, safeMarksLeft: 2 };
  const h = await startCoordinator(html, { interactions: true, classify: () => borderlineVerdict,
    controlMessage(message) {
      messages.push(message);
      if (message.type !== 'xControlMarkSafe') return controls;
      return { ...controls, activeAt: Date.now() + 86400000, safeMarks: [{ key, video: true, active: false, activeAt: Date.now() + 86400000 }] };
    } });
  const root = () => h.window.document.getElementById('video-root');
  const findButton = label => [...h.window.document.querySelectorAll('button')].find(b => b.textContent === label);
  try {
    await flush(h.window, 12);
    assert.equal(root().dataset.tabcloserMediaState, 'protected');
    assert.equal(root().dataset.tabcloserMediaReason, 'visual');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByPoster: { [posterUrl]: { url: source } } } });
    root().closest('a').querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /Custos checks the video again/);
    const markButton = findButton('Mark not sensitive…');
    markButton.click();
    markButton.click();
    await flush(h.window, 6);
    const sent = messages.find(message => message.type === 'xControlMarkSafe');
    assert.equal(sent.key, key.replace(/\.jpg$/, ''), 'image keys carry no file extension');
    assert.equal(sent.url, posterUrl);
    assert.equal(sent.videoSource, source, 'the background gets the video file to sample');
    assert.equal(sent.video, true, 'and is told that this is a video, whatever its thumbnail’s address says');
    assert.equal(root().dataset.tabcloserMediaState, 'protected', 'a pending mark keeps the video hidden');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [{ key, video: false, active: true, activeAt: 1 }] } });
    await flush(h.window, 12);
    assert.notEqual(root().dataset.tabcloserMediaState, 'safe', 'a mark made when only its thumbnail was checked does not');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [] } });
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [{ key, video: true, active: true, activeAt: 1 }] } });
    await flush(h.window, 12);
    assert.equal(root().dataset.tabcloserMediaState, 'safe', 'an active mark releases the video');
    assert.equal(root().dataset.tabcloserMediaReason, 'marked');
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [] } });
    await flush(h.window, 12);
    // The video is checked again (its frames now, since its file is known);
    // it stays covered while that check runs.
    assert.notEqual(root().dataset.tabcloserMediaState, 'safe', 'removing the mark covers it again');
    assert.ok(root().closest('a').querySelector('.tabcloser-media-overlay'));
  } finally { h.dom.window.close(); }
});

test('the right-click hide items only show when the media or text is not already hidden', async () => {
  const html = '<article><a href="/example/status/600"><time>1h</time></a><div id="text" data-testid="tweetText">Hello</div>' +
    '<a href="/example/status/600/photo/1"><div id="hidden-photo" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/hidden.jpg"></div></a>' +
    '<a href="/example/status/600/photo/2"><div id="safe-photo" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/safe.jpg"></div></a></article>';
  const h = await startCoordinator(html, { interactions: true,
    classify: message => message.url?.includes('hidden') ? borderlineVerdict : { verdict: 'safe', reason: 'visual' } });
  const stateFor = async id => {
    h.window.document.getElementById(id).dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true }));
    const [state] = (await h.sendContentMessage({ type: 'xContextMenuState' })).filter(Boolean);
    return JSON.parse(JSON.stringify(state)); // a plain object from the page's realm
  };
  try {
    await flush(h.window, 12);
    assert.deepEqual(await stateFor('hidden-photo'), { media: false, text: true }, 'covered media offers no media hide');
    assert.deepEqual(await stateFor('safe-photo'), { media: true, text: true });
    assert.deepEqual(await stateFor('text'), { media: false, text: true }, 'no media hide on text');
    h.window.document.getElementById('text').dataset.tabcloserQuoted = 'yes';
    assert.deepEqual(await stateFor('safe-photo'), { media: true, text: false }, 'text replaced by a quote offers no text hide');
  } finally { h.dom.window.close(); }
});

// X's late-2026 web client renders without data-testid attributes: a post is
// a div[role=article][data-href] around <article role="none">, and its parts
// carry ids ending in -author, -text, -attachments, -counts.
const post2026 = (id, media, { liked = false } = {}) => `
  <div role="article" data-href="/nasa/status/${id}" id="post-${id}">
    <article role="none">
      <div id="_R_${id}_-author"><a href="/nasa">NASA</a><span dir="ltr">@nasa</span></div>
      <div dir="auto" lang="en"><span id="_R_${id}_-text">Post ${id}</span></div>
      <div id="_R_${id}_-attachments">${media}</div>
      <div id="_R_${id}_-counts"><div data-engagement-action="like"><button id="like-${id}" type="button"
        aria-label="10 Likes. Like" aria-pressed="${liked}"><svg><use href="#icon-heart"></use></svg></button></div></div>
    </article>
  </div>`;

test('X 2026 markup: post photos without test IDs are found, and X’s label by file URL hides them', async () => {
  const photo = '<a href="/nasa/status/801/photo/1"><div><div><img id="photo-801" alt="Image" src="https://pbs.twimg.com/media/NEWPIC?format=jpg&name=small"></div></div></a>';
  const h = await startCoordinator(`<main>${post2026(801, photo)}</main>`, {
    url: 'https://x.com/home', config: { labeled: { enabled: true }, model: { enabled: false } },
  });
  try {
    const image = h.window.document.getElementById('photo-801');
    const root = () => image.closest('[data-tabcloser-media-state]');
    assert.notEqual(root()?.dataset.tabcloserMediaState, 'protected', 'labels-only mode leaves unlabeled media alone');
    // X's data names the file "NEWPIC.jpg"; the page asks for "NEWPIC?format=jpg".
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: ['https://pbs.twimg.com/media/NEWPIC.jpg'], tweetIds: [] } });
    await flush(h.window, 12);
    assert.equal(root()?.dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: a video whose only post link is the data-href wrapper is labeled by post ID', async () => {
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/9/img/p.jpg?format=jpg&name=small';
  const video = `<div role="group" aria-label="Video"><div><img alt="" src="${poster}"><video id="video-802" poster="${poster}"></video></div></div>`;
  const h = await startCoordinator(`<main>${post2026(802, video)}</main>`, {
    url: 'https://x.com/home', config: { labeled: { enabled: true }, model: { enabled: false } },
  });
  try {
    const element = h.window.document.getElementById('video-802');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['802'] } });
    await flush(h.window, 12);
    assert.equal(element.closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: Like is blocked on a post with hidden media; Unlike stays available', async () => {
  const photo = id => `<a href="/nasa/status/${id}/photo/1"><div><img alt="Image" src="https://pbs.twimg.com/media/P${id}?format=jpg&name=small"></div></a>`;
  const h = await startCoordinator(`<main>${post2026(803, photo(803))}${post2026(804, photo(804), { liked: true })}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, blockLike: true },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
  });
  try {
    const click = id => {
      const event = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      h.window.document.querySelector(`#like-${id} use`).dispatchEvent(event);
      return event.defaultPrevented;
    };
    assert.equal(h.window.document.querySelector('#post-803 [data-tabcloser-media-state]').dataset.tabcloserMediaState, 'protected');
    assert.equal(click(803), true, 'liking media the user never saw is blocked');
    assert.equal(click(804), false, 'an existing like can still be undone');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: the L shortcut does not like a post with hidden media', async () => {
  const photo = id => `<a href="/nasa/status/${id}/photo/1"><div><img alt="Image" src="https://pbs.twimg.com/media/L${id}?format=jpg&name=small"></div></a>`;
  // On its own page, the post has neither a role nor an address around it.
  const open = post2026(827, photo(827)).replace(/role="article" data-href="[^"]*"/, 'tabindex="-1" data-navigation-stop');
  const h = await startCoordinator(`<main>${open}${post2026(828, photo(828))}${post2026(829, photo(829))}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, blockLike: true },
    classify: message => (message.url.includes('L829') ? { verdict: 'safe', reason: 'visual' } : { verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
  });
  try {
    await flush(h.window, 12);
    // X gives the focus to the element around the <article>, not to the article.
    const pressL = id => {
      const post = h.window.document.getElementById('post-' + id);
      post.tabIndex = 0;
      post.focus();
      assert.equal(h.window.document.activeElement, post);
      const event = new h.window.KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true });
      post.dispatchEvent(event);
      return event.defaultPrevented;
    };
    assert.equal(pressL(828), true, 'a post in a timeline');
    assert.equal(pressL(827), true, 'the post whose page is open');
    assert.equal(pressL(829), false, 'a post that shows all of its media');
  } finally { h.dom.window.close(); }
});

// X lays its own link over a photo, so the pointer never meets the photo.
for (const [level, config] of [['on', { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } }], ['Off', { labeled: { enabled: false }, model: { enabled: false } }]]) {
  test('X 2026 markup: a photo can be hidden by right-click, with the level ' + level, async () => {
    const photo = index => `<div class="relative"><div inert class="h-full w-full"><div data-slot="xds-context-menu-trigger">
      <img id="photo-${index}" alt="Image" src="https://pbs.twimg.com/media/Walk${index}?format=jpg&name=small"></div></div>
      <a id="link-${index}" href="/nasa/status/830/photo/${index}" class="absolute inset-0 z-10"><span class="sr-only">View media</span></a></div>`;
    const controls = { ok: true, posts: [], texts: [], media: [], revealDailySec: 0 };
    const h = await startCoordinator(`<main>${post2026(830, `<div class="flex">${photo(1)}${photo(2)}</div>`)}</main>`, {
      url: 'https://x.com/home', interactions: true, config,
      controlMessage: message => (message.type === 'xControlHide' ? { ...controls, media: [message.key] } : controls),
    });
    const { document } = h.window;
    const rightClick = async id => {
      document.getElementById(id).dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
      const [state] = (await h.sendContentMessage({ type: 'xContextMenuState' })).filter(Boolean);
      return JSON.parse(JSON.stringify(state));
    };
    const stateOf = index => document.getElementById('photo-' + index).closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaReason;
    try {
      await flush(h.window, 12);
      assert.deepEqual(await rightClick('link-2'), { media: true, text: true });
      await h.sendContentMessage({ type: 'xManualHideSelection', scope: 'media' });
      await flush(h.window, 12);
      assert.equal(stateOf(2), 'manual', 'the photo under the pointer');
      assert.notEqual(stateOf(1), 'manual', 'and no other one');
      assert.deepEqual(await rightClick('link-2'), { media: false, text: true }, 'nothing to offer for what is hidden');
    } finally { h.dom.window.close(); }
  });
}

// Over a video X shows a menu of its own. Shift gets the browser's, but then the
// page is not told of the right-click: only the browser knows what was clicked.
for (const [level, config] of [['on', { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } }], ['Off', { labeled: { enabled: false }, model: { enabled: false } }]]) {
  test('X 2026 markup: a video can be hidden by Shift and right-click, with the level ' + level, async () => {
    const still = 'https://pbs.twimg.com/amplify_video_thumb/832/img/still.jpg?format=jpg&name=medium';
    const player = `<div class="relative"><div aria-label="Video" role="group"><div class="isolate"><video id="player" poster="${still}" src="blob:https://x.com/832"></video>
      <div data-slot="xds-context-menu-trigger"><button id="layer" type="button" aria-label="Play"></button><div><img alt="Video thumbnail" src="${still}"></div></div></div></div></div>`;
    const controls = { ok: true, posts: [], texts: [], media: [], revealDailySec: 0 };
    const h = await startCoordinator(`<main>${post2026(832, player)}${post2026(833, '')}</main>`, {
      url: 'https://x.com/home', interactions: true, config,
      controlMessage: message => (message.type === 'xControlHide' ? { ...controls, media: [message.key] } : controls),
    });
    const { document } = h.window;
    const clicked = [document.getElementById('layer'), document.querySelector('#post-832 [lang] span'), document.querySelector('#post-833 [lang] span')];
    h.window.browser.menus = { getTargetElement: id => clicked[id] || null };
    const offered = async targetElementId => JSON.parse(JSON.stringify((await h.sendContentMessage({ type: 'xContextMenuState', targetElementId })).filter(Boolean)[0]));
    try {
      await flush(h.window, 24);
      // An ordinary right-click before, of which the page was told.
      clicked[2].dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
      assert.deepEqual(await offered(0), { media: true, text: true });
      assert.deepEqual(await offered(1), { media: false, text: true }, 'no media hide on text');
      await h.sendContentMessage({ type: 'xManualHideSelection', scope: 'media', targetElementId: 0 });
      await flush(h.window, 12);
      assert.equal(document.getElementById('player').closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaReason, 'manual');
      assert.deepEqual(await offered(0), { media: false, text: true });
      assert.deepEqual(await offered(9), { media: false, text: false }, 'what was clicked is gone: nothing else is taken for it');
    } finally { h.dom.window.close(); }
  });
}

test('X 2026 markup: a video added to a reply is not taken for media of the hidden post on the page', async () => {
  const still = 'https://pbs.twimg.com/amplify_video_thumb/831/img/still.jpg';
  const h = await startCoordinator(`<main>${post2026(831, `<div role="group"><video id="post-video" poster="${still}" src="blob:https://x.com/831"></video></div>`)}
    <form><div role="textbox" contenteditable="true"></div><div><video id="own" src="blob:https://x.com/own"></video><button id="remove" type="button"><svg></svg></button></div></form>
    <aside><div><video id="docked" poster="${still}" src="blob:https://x.com/831-docked"></video></div></aside></main>
    <div><div><video id="bare" src="blob:https://x.com/831-bare"></video></div></div>`, {
    url: 'https://x.com/nasa/status/831',
    config: { labeled: { enabled: true }, model: { enabled: false } },
  });
  const { document } = h.window;
  const stateOf = id => document.getElementById(id).closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState;
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['831'], videoSourcesByTweetId: {} } });
    await flush(h.window, 12);
    assert.equal(stateOf('post-video'), 'protected');
    for (const id of ['docked', 'bare']) assert.equal(stateOf(id), 'protected', id + ': a player of X’s beside the post is still taken for the post’s');
    assert.notEqual(stateOf('own'), 'protected');
    let reached = 0;
    document.querySelector('form').addEventListener('click', () => { reached += 1; });
    document.getElementById('remove').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(reached, 1, 'its buttons work');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: a press on covered media never reaches X; on safe media it does', async () => {
  const photo = id => `<a href="/nasa/status/${id}/photo/1"><div><img id="photo-${id}" alt="Image" src="https://pbs.twimg.com/media/Q${id}?format=jpg&name=small"></div></a>`;
  const h = await startCoordinator(`<main>${post2026(805, photo(805))}${post2026(806, photo(806))}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: message => (JSON.stringify(message).includes('Q805') ? { verdict: 'protect', reason: 'visual' } : { verdict: 'safe', reason: 'visual' }),
  });
  try {
    await flush(h.window, 12);
    const stateOf = id => h.window.document.getElementById('photo-' + id).closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState;
    assert.equal(stateOf(805), 'protected');
    assert.equal(stateOf(806), 'safe');
    // X's client listens below the window, as React does on its root.
    const seen = [];
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      h.window.document.querySelector('main').addEventListener(type, event => seen.push(type + ':' + event.target.id));
    }
    const press = id => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        const Event = type.startsWith('pointer') && h.window.PointerEvent ? h.window.PointerEvent : h.window.MouseEvent;
        h.window.document.getElementById('photo-' + id).dispatchEvent(new Event(type, { bubbles: true, cancelable: true, button: 0 }));
      }
    };
    press(805);
    assert.deepEqual(seen, [], 'X never sees a press on covered media, so its photo viewer cannot open');
    press(806);
    assert.deepEqual(seen, ['pointerdown:photo-806', 'mousedown:photo-806', 'pointerup:photo-806', 'mouseup:photo-806']);
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: a photo in a full-screen viewer gets a cell its own size, never the viewer', async () => {
  // A viewer layer like X's: the photo, and icon-only buttons with no text.
  const html = `<main>${post2026(807, '')}</main>
    <div id="viewer" style="position: fixed; inset: 0">
      <div id="viewer-body">
        <div id="stage"><img id="viewer-photo" alt="Image" src="https://pbs.twimg.com/media/V807?format=jpg&name=large"></div>
        <button id="close" aria-label="Close"><svg></svg></button>
      </div>
    </div>`;
  const h = await startCoordinator(html, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
    prepare(window) {
      const full = { x: 0, y: 0, left: 0, top: 0, width: window.innerWidth, height: window.innerHeight, right: window.innerWidth, bottom: window.innerHeight };
      const original = window.HTMLElement.prototype.getBoundingClientRect;
      window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
        if (this.id === 'viewer' || this.id === 'viewer-body') return full;
        if (this.id === 'stage') return { x: 212, y: 84, left: 212, top: 84, width: 600, height: 600, right: 812, bottom: 684 };
        return original.call(this);
      };
    },
  });
  try {
    await flush(h.window, 12);
    const root = h.window.document.getElementById('viewer-photo').closest('[data-tabcloser-media-state]');
    assert.equal(root?.id, 'stage', 'the photo is hidden in a cell its own size');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.document.getElementById('close').closest('[data-tabcloser-media-state], [data-tabcloser-overlay-host]'), null,
      'the viewer’s Close button stays outside the cover');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: a photo in a native dialog stays inside the dialog', async () => {
  const html = `<main>${post2026(808, '')}</main>
    <div id="portal"><dialog id="dialog" open><div id="frame"><img id="dialog-photo" alt="Image" src="https://pbs.twimg.com/media/D808?format=jpg&name=large"></div></dialog></div>`;
  const h = await startCoordinator(html, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.9 }),
  });
  try {
    await flush(h.window, 12);
    const root = h.window.document.getElementById('dialog-photo').closest('[data-tabcloser-media-state]');
    assert.equal(root?.id, 'frame');
  } finally { h.dom.window.close(); }
});

// As X renders a gallery photo: the media wrapper is inert and the photo link is
// a sibling drawn over it. The small one in a quoted post has a link inside too.
for (const [kind, open, close] of [['a photo', '<div data-slot="xds-context-menu-trigger" class="h-full w-full">', '</div>'], ['a small quoted photo', '<a aria-label="Image" href="/nasa/status/809/photo/1">', '</a>']]) test('X 2026 markup: the cover of ' + kind + ' sits above X’s link layer, outside the inert media wrapper, and clicks reach Custos', async () => {
  const cell = `<div class="relative h-full w-full" id="cell">
      <div inert="" class="h-full w-full" id="wrapper">${open}
        <img id="photo-809" alt="Image" class="h-full w-full object-cover" src="https://pbs.twimg.com/media/G809?format=jpg&name=large">${close}</div>
      <a class="absolute inset-0 z-10" id="photo-link" href="/nasa/status/809/photo/1"><span class="sr-only">Open image</span></a>
    </div>`;
  const h = await startCoordinator(`<main>${post2026(809, `<div class="relative">${cell}</div>`)}</main>`, {
    url: 'https://x.com/nasa/status/809',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'protect', reason: 'visual' }),
    interactions: true,
  });
  try {
    await flush(h.window, 12);
    const document = h.window.document;
    const root = document.getElementById('photo-809').closest('[data-tabcloser-media-state]');
    assert.equal(root?.dataset.tabcloserMediaState, 'protected');
    const overlay = document.querySelector('.tabcloser-media-overlay');
    assert.ok(overlay, 'the media is covered');
    assert.equal(overlay.closest('[inert]'), null, 'the cover is outside the inert wrapper, so its buttons can be clicked');
    assert.equal(overlay.parentElement.id, 'cell', 'the cover is on the cell that holds the photo and X’s link');
    assert.ok(document.getElementById('photo-link').compareDocumentPosition(overlay) & h.window.Node.DOCUMENT_POSITION_FOLLOWING,
      'the cover comes after X’s link, so it is drawn above it');
    // Whatever lands on X's link layer (a click that misses the cover) is kept from X.
    const seen = [];
    for (const type of ['pointerdown', 'mousedown', 'click']) document.querySelector('main').addEventListener(type, () => seen.push(type));
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      const Event = type === 'pointerdown' && h.window.PointerEvent ? h.window.PointerEvent : h.window.MouseEvent;
      document.getElementById('photo-link').dispatchEvent(new Event(type, { bubbles: true, cancelable: true, button: 0 }));
    }
    assert.deepEqual(seen, [], 'X’s photo link never opens the viewer for covered media');
    assert.ok(document.querySelector('.tabcloser-control-panel'), 'the click opens “Why hidden?” instead');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: a cover moves along when X’s link layer comes after the photo, and leaves with its verdict', async () => {
  for (const verdict of ['safe', 'protect']) {
    let decide;
    const h = await startCoordinator(`<main>${post2026(809, `<div class="relative" id="cell"><div inert=""><a aria-label="Image" href="/nasa/status/809/photo/1">
        <img alt="Image" src="https://pbs.twimg.com/media/G809?format=jpg&name=small"></a></div></div>`)}</main>`, {
      url: 'https://x.com/nasa/status/809',
      config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
      classify: () => new Promise(resolve => { decide = resolve; }),
      interactions: true,
    });
    try {
      await flush(h.window, 12);
      const document = h.window.document;
      const covers = () => [...document.querySelectorAll('.tabcloser-media-overlay')].map(cover => cover.parentElement.id);
      const hosts = () => [...document.querySelectorAll('[data-tabcloser-overlay-host]')].map(host => host.id);
      assert.equal(covers().length, 1, 'covered while it is checked');
      document.getElementById('cell').insertAdjacentHTML('beforeend', '<a class="absolute inset-0 z-10" href="/nasa/status/809/photo/1"><span class="sr-only">Open image</span></a>');
      await flush(h.window, 12);
      assert.deepEqual([covers(), hosts()], [['cell'], ['cell']], 'the cover is above the link now');
      decide({ verdict, reason: 'visual' });
      await flush(h.window, 12);
      const expected = verdict === 'safe' ? [] : ['cell'];
      assert.deepEqual([covers(), hosts()], [expected, expected], verdict);
    } finally { h.dom.window.close(); }
  }
});

test('X 2026 markup: media X places directly under <html> or <body> never makes the page a media cell', async () => {
  const photo = '<a href="/nasa/status/810/photo/1"><div><img id="photo-810" alt="Image" src="https://pbs.twimg.com/media/T810?format=jpg&name=small"></div></a>';
  const h = await startCoordinator(`<main>${post2026(810, photo)}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'safe', reason: 'visual' }),
  });
  try {
    const document = h.window.document;
    // As X does when it preloads a photo: files outside any post.
    for (const [parent, id] of [[document.documentElement, 'top-image'], [document.body, 'body-image']]) {
      const image = document.createElement('img');
      image.id = id;
      image.src = 'https://pbs.twimg.com/media/PRELOAD' + id + '?format=jpg&name=large';
      parent.appendChild(image);
    }
    const video = document.createElement('video');
    video.src = 'https://video.twimg.com/amplify_video/1/vid/avc1/720x1280/v.mp4';
    document.documentElement.appendChild(video);
    await flush(h.window, 16);
    for (const element of [document.documentElement, document.body, document.querySelector('main')]) {
      assert.equal(element.hasAttribute('data-tabcloser-media-state'), false, element.tagName + ' is never a media cell');
      assert.equal([...element.children].some(child => child.classList.contains('tabcloser-media-overlay')), false, 'no cover over the whole ' + element.tagName);
    }
    assert.equal(document.getElementById('photo-810').closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState, 'safe', 'post media is still handled');
  } finally { h.dom.window.close(); }
});

test('X 2026 markup: photos a carousel clips are checked once the post comes into view, not when swiped to', async () => {
  const cell = n => `<div class="relative h-full w-[306px] shrink-0">
      <div inert="" class="h-full w-full"><img id="carousel-${n}" alt="Image" src="https://pbs.twimg.com/media/C812_${n}?format=jpg&name=small" loading="lazy"></div>
      <a class="absolute inset-0 z-10" href="/nasa/status/812/photo/${n}"><span class="sr-only">Open image</span></a>
    </div>`;
  const h = await startCoordinator(`<main>${post2026(812, `<div class="flex overflow-x-auto">${[1, 2, 3].map(cell).join('')}</div>`)}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'safe', reason: 'visual' }),
    prepare(window) {
      // Only the first photo is on screen; the carousel clips the others.
      window.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; }
        observe(target) {
          if (target.querySelector?.('#carousel-1')) window.setTimeout(() => this.callback([{ isIntersecting: true, target }]), 0);
        }
        unobserve() {}
        disconnect() {}
      };
    },
  });
  try {
    await flush(h.window, 16);
    for (const n of [1, 2, 3]) {
      assert.equal(h.window.document.getElementById('carousel-' + n).closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState, 'safe',
        'photo ' + n + ' is checked before it is swiped to');
    }
  } finally { h.dom.window.close(); }
});

test('Custos\'s own video probe is never treated as post media, wherever it sits', async () => {
  const photo = '<a href="/nasa/status/811/photo/1"><div><img id="photo-811" alt="Image" src="https://pbs.twimg.com/media/T811?format=jpg&name=small"></div></a>';
  const h = await startCoordinator(`<main>${post2026(811, photo)}</main>`, {
    url: 'https://x.com/home',
    config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => ({ verdict: 'safe', reason: 'visual' }),
  });
  try {
    const document = h.window.document;
    const wrapper = document.createElement('div');
    wrapper.id = 'probe-wrapper';
    const probe = document.createElement('video');
    probe.className = 'tabcloser-video-probe';
    probe.src = 'https://video.twimg.com/amplify_video/2/vid/avc1/480x852/p.mp4';
    wrapper.appendChild(probe);
    document.body.appendChild(wrapper);
    const bare = document.createElement('video');
    bare.className = 'tabcloser-video-probe';
    bare.src = 'https://video.twimg.com/tweet_video/PROBE.mp4';
    document.documentElement.appendChild(bare);
    await flush(h.window, 16);
    for (const element of [wrapper, document.documentElement, document.body]) {
      assert.equal(element.hasAttribute('data-tabcloser-media-state'), false, (element.id || element.tagName) + ' never becomes a media cell for a probe');
    }
    assert.equal(document.querySelectorAll('.tabcloser-media-overlay').length <= 1, true, 'no cover is drawn for a probe');
    assert.equal(document.getElementById('photo-811').closest('[data-tabcloser-media-state]')?.dataset.tabcloserMediaState, 'safe', 'post media is still handled');
  } finally { h.dom.window.close(); }
});

// Gecko goes on showing the former picture of a reused <img>, and naming it in
// `currentSrc`, until the new file has arrived and is decoded.
function holdPictures(window) {
  const pictures = window.HTMLImageElement.prototype;
  const shown = new Map([...window.document.images].map(image => [image, image.src]));
  const decoding = [];
  Object.defineProperty(pictures, 'currentSrc', { configurable: true, get() { return shown.get(this) ?? this.src; } });
  Object.defineProperty(pictures, 'complete', { configurable: true, get() { return this.currentSrc === this.src; } });
  pictures.decode = () => new Promise(resolve => { decoding.push(resolve); });
  return {
    async arrive(image) {
      shown.set(image, image.src);
      image.dispatchEvent(new window.Event('load'));
      await flush(window, 12);
    },
    async decode() {
      for (const done of decoding.splice(0)) done();
      await flush(window, 12);
    },
  };
}

test('a reused <img> is judged by its new picture, and stays covered until that has replaced the former one', async () => {
  let pictures;
  const h = await startCoordinator(controlFixture, {
    prepare: window => { pictures = holdPictures(window); },
    classify: message => (/Adult/.test(message.url) ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 } : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }),
  });
  try {
    const root = h.window.document.getElementById('controlled-image');
    const image = root.querySelector('img');
    const state = () => root.dataset.tabcloserMediaState;
    const give = async (name, size = 'small') => { image.src = 'https://pbs.twimg.com/media/' + name + '?format=jpg&name=' + size; await Promise.resolve(); };
    assert.equal(state(), 'safe');
    for (const time of ['first', 'remembered']) {
      await give('Adult');
      assert.equal(state(), 'pending', 'covered again before anything is painted');
      await flush(h.window, 12);
      assert.equal(state(), 'protected', 'judged by its new picture while it still shows the former one');
      await pictures.arrive(image);
      await give('Garden');
      await flush(h.window, 12);
      assert.equal(state(), 'pending', time + ': found safe, but the hidden picture is still on screen');
      await pictures.arrive(image);
      assert.equal(state(), 'pending', time + ': and goes on being so until the new one is decoded');
      await pictures.decode();
      assert.equal(state(), 'safe', time);
    }
    await give('Garden', 'large');
    await flush(h.window, 12);
    assert.equal(state(), 'safe', 'another size of a picture is no other picture');
    // X can also do it while the post is out of the page, where nothing is observed.
    await give('Adult');
    await flush(h.window, 12);
    await pictures.arrive(image);
    const article = root.closest('article');
    article.remove();
    await flush(h.window, 12);
    await give('Garden');
    h.window.document.body.appendChild(article);
    await flush(h.window, 12);
    assert.equal(state(), 'pending');
    await pictures.arrive(image);
    await pictures.decode();
    assert.equal(state(), 'safe');
  } finally { h.dom.window.close(); }
});

// What the player showed before: found adult here, or hidden by X's own label
// without any check.
for (const label of ['found adult', 'labelled by X']) {
  test('a reused <video> stays covered until its new poster has replaced a former one ' + label, async () => {
    const poster = id => 'https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/p.jpg';
    const copies = [];
    const h = await startCoordinator('<main id="slot"></main>', {
      url: 'https://x.com/home',
      prepare(window) {
        // However long that takes: waits of seconds end at once.
        hurry(window);
        window.Image = class extends window.EventTarget {
          complete = false;
          constructor() { super(); copies.push(this); }
          decode() { return Promise.resolve(); }
        };
      },
      classify: message => (label === 'found adult' && /adult/.test(message.url)
        ? { verdict: 'protect', reason: 'visual', adultScore: 0.9 } : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }),
    });
    try {
      if (label === 'labelled by X') await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['541'] } });
      h.window.document.getElementById('slot').innerHTML = '<article><a href="/someone/status/541"><time>1h</time></a>' +
        '<div id="player" data-testid="videoComponent"><video poster="' + poster('adult') + '"></video></div></article>';
      await flush(h.window, 12);
      const player = h.window.document.getElementById('player');
      const state = () => player.dataset.tabcloserMediaState;
      const give = async (post, name) => {
        player.closest('article').querySelector('a').setAttribute('href', '/someone/status/' + post);
        player.querySelector('video').poster = poster(name);
        await flush(h.window, 40);
      };
      assert.equal(state(), 'protected');
      for (const time of ['first', 'remembered']) {
        await give('542', 'garden');
        assert.equal(state(), 'pending', time);
        for (const copy of copies.splice(0)) { copy.complete = true; copy.dispatchEvent(new h.window.Event('load')); }
        await new Promise(resolve => { setTimeout(resolve, 80); });
        await flush(h.window, 12);
        assert.equal(state(), 'safe', time);
        await give('541', 'adult');
        assert.equal(state(), 'protected', time);
      }
    } finally { h.dom.window.close(); }
  });
}

// X's late-2026 markup, which has no test IDs: the cell of a medium is whatever
// holds only that one. A player has X's own copy of its thumbnail over it.
const stillAddress = name => (/^\d/.test(name) ? 'https://pbs.twimg.com/amplify_video_thumb/' + name + '/img/p.jpg' : 'https://pbs.twimg.com/media/' + name + '?format=jpg&name=small');
const bareMedium = (post, name, index = 1) => (/^\d/.test(name)
  ? '<div role="group"><div class="player"><video poster="' + stillAddress(name) + '"></video><div class="cover"><img src="' + stillAddress(name) + '"></div><div class="controls"></div></div></div>'
  : '<div class="relative"><div inert><img src="' + stillAddress(name) + '"></div><a href="/u/status/' + post + '/photo/' + index + '"></a></div>');
const barePost = (post, ...names) => '<div role="article" data-href="/u/status/' + post + '"><article><div lang="en" dir="auto">Some words about the post</div>' +
  '<div class="attached">' + names.map((name, index) => bareMedium(post, name, index + 1)).join('') + '</div></article></div>';
const bareOptions = {
  url: 'https://x.com/home',
  classify: message => (/adult|\/9\d*\//i.test(message.url) ? { verdict: 'protect', reason: 'visual', adultScore: 0.95 } : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }),
};
// Any cell around a medium can cover it, not just its own.
const bareState = (h, name) => {
  const elements = [...h.window.document.querySelectorAll('img, video')].filter(element => !element.closest('.tabcloser-media-overlay') &&
    (element.getAttribute('poster') || element.getAttribute('src')) === stillAddress(name));
  return elements.map(element => {
    const states = [];
    for (let node = element; node; node = node.parentElement) if (node.dataset.tabcloserMediaState) states.push(node.dataset.tabcloserMediaState);
    return states.length ? states.find(state => state !== 'safe') || 'safe' : 'no cell';
  }).join();
};

test('media that was alone in its post gets a cell again when X adds more', async () => {
  for (const [first, second] of [['7', 'GardenB'], ['GardenA', '8'], ['AdultA', 'GardenB'], ['GardenA', 'AdultB']]) {
    const h = await startCoordinator('<main>' + barePost('321', first) + '</main>', bareOptions);
    try {
      const expected = name => (/Adult/.test(name) ? 'protected' : /^\d/.test(name) ? 'safe,safe' : 'safe');
      assert.equal(bareState(h, first), expected(first));
      h.window.document.querySelector('.attached').insertAdjacentHTML('beforeend', bareMedium('321', second, 2));
      await Promise.resolve();
      assert.doesNotMatch(bareState(h, first) + bareState(h, second), /no cell/, 'at once');
      await flush(h.window, 20);
      assert.deepEqual([bareState(h, first), bareState(h, second)], [expected(first), expected(second)], first + ', ' + second);
    } finally { h.dom.window.close(); }
  }
});

// Counts the passes over the page that follow each other before it gets a turn,
// and ends a row of them that never would.
const countPasses = window => {
  const queueMicrotask = window.queueMicrotask.bind(window);
  let inARow = 0;
  window.mostPasses = 0;
  window.queueMicrotask = work => {
    if (!inARow) window.setTimeout(() => { inARow = 0; }, 0);
    inARow += 1;
    window.mostPasses = Math.max(window.mostPasses, inARow);
    if (inARow <= 2000) queueMicrotask(work);
  };
};

test('a player without a poster yet, or with another one than its still, never holds up the page', async () => {
  const player = poster => '<video src="blob:https://x.com/1"' + (poster ? ' poster="' + stillAddress(poster) + '"' : '') + '></video>';
  const post = (still, video) => '<div role="article" data-href="/u/status/324"><article><div lang="en" dir="auto">Some words about the post</div>' +
    '<div class="attached"><div role="group"><div class="player">' + video + '<div class="controls"><div><img src="' + stillAddress(still) + '"></div><span>0:27</span></div></div></div></div></article></div>';
  const label = { type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['324'] } };
  for (const { name, still, first = '', later, labelled = false, expected } of [
    { name: 'labelled, the player comes later', still: '7', later: player(), labelled: true, expected: 'protected' },
    { name: 'found adult, the player comes later', still: '9', later: player(), expected: 'protected' },
    { name: 'labelled, two pictures', still: '7', first: player('8'), labelled: true, expected: 'protected' },
    { name: 'harmless, the player comes later', still: '7', later: player(), expected: 'safe' },
    { name: 'harmless, two pictures', still: '7', first: player('8'), expected: 'safe' },
  ]) {
    const h = await startCoordinator('<main></main>', { ...bareOptions, prepare: countPasses });
    try {
      const { document } = h.window;
      if (labelled) await h.sendContentMessage(label);
      document.querySelector('main').innerHTML = post(still, first);
      await flush(h.window, 20);
      if (later) document.querySelector('.player').insertAdjacentHTML('afterbegin', later);
      await flush(h.window, 20);
      assert.ok(h.window.mostPasses < 20, name + ': ' + h.window.mostPasses + ' passes in a row');
      const states = element => {
        const found = [];
        for (let node = element; node; node = node.parentElement) if (node.dataset.tabcloserMediaState) found.push(node.dataset.tabcloserMediaState);
        return found.find(state => state !== 'safe') || found[0] || 'no cell';
      };
      const video = document.querySelector('.player video');
      assert.deepEqual([states(video), states(document.querySelector('.controls img'))], [expected, expected], name);
      video.poster = stillAddress(still);
      await flush(h.window, 20);
      assert.deepEqual([states(video), states(document.querySelector('.controls img'))], [expected, expected], name + ', once it has its poster');
      assert.ok(h.window.mostPasses < 20, name + ', once it has its poster');
    } finally { h.dom.window.close(); }
  }
});

test('media is covered before it is painted, however many changes X made before it', async () => {
  // A frame is painted when the test says so. Firefox holds timers back while a page loads.
  let frames = [], held = null;
  const h = await startCoordinator('<main></main>', {
    url: 'https://x.com/home', config: { labeled: { enabled: true }, model: { enabled: false } },
    prepare(window) {
      const { setTimeout } = window;
      window.requestAnimationFrame = work => frames.push(work);
      window.setTimeout = (work, ...rest) => (held ? held.push(work) : setTimeout.call(window, work, ...rest));
    },
  });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['398', '399'] } });
    held = [];
    const add = async (post, name) => {
      h.window.document.querySelector('main').insertAdjacentHTML('beforeend', barePost(post, name));
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    };
    const paint = () => { const due = frames; frames = []; for (const work of due) work(); };
    for (const [labelled, name] of [['398', 'GardenX'], ['399', 'GardenY']]) {
      for (let change = 0; change < 60; change += 1) await add(String(400 + change), 'Garden' + change);
      await add(labelled, name);
      paint();
      assert.equal(bareState(h, name), 'protected');
    }
  } finally { h.dom.window.close(); }
});

test('passes over the page that each cause the next one leave it its turns', async () => {
  const h = await startCoordinator('<main>' + barePost('325', 'GardenA') + '</main>', {
    ...bareOptions,
    prepare(window) {
      countPasses(window);
      // Stands for anything that changes the page whenever a cell is covered.
      let changes = 0;
      window.TabCloserXInteractions = {
        refresh() {}, stopReveal() {}, manuallyHidden: () => false,
        decorate(root) { root.querySelector('img').setAttribute('srcset', stillAddress('GardenA') + ' ' + (changes += 1) + 'w'); },
      };
    },
  });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['325'] } });
    await flush(h.window, 20);
    assert.ok(h.window.mostPasses < 100, h.window.mostPasses + ' passes in a row');
    assert.equal(bareState(h, 'GardenA'), 'protected');
  } finally { h.dom.window.close(); }
});

// Its thumbnail comes from the server of X's live broadcasts, and no file of it is named.
test('a live broadcast is judged by its thumbnail, at once', async () => {
  const address = 'https://prod-fastly-p.video.pscp.tv/Transcoding/v1/live_thumbnail/key/latest.jpg?token=1';
  const still = '<div><img alt="Video thumbnail" src="' + address + '"></div>';
  const player = '<video poster="' + address + '" src="blob:https://x.com/1"></video>';
  for (const [name, media] of [['player', player], ['player and still', player + still], ['still', still]]) {
    for (const adult of [false, true]) {
      const asked = [];
      const h = await startCoordinator('<main></main>', {
        url: 'https://x.com/home',
        classify: message => { asked.push(message.url); return { verdict: adult ? 'protect' : 'safe', reason: 'visual', adultScore: adult ? 0.95 : 0.01 }; },
      });
      try {
        const { document } = h.window;
        document.querySelector('main').innerHTML = '<div role="article" data-href="/u/status/326"><article><div lang="en" dir="auto">We are live</div>' +
          '<div class="attached"><div role="group"><div class="player">' + media + '</div></div></div></article></div>';
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        const cell = document.querySelector('[data-tabcloser-media-state]');
        assert.equal(cell?.dataset.tabcloserMediaState, 'pending', name + ': covered before it is painted');
        // Without the waits of 2 and 8 s that a failed check would cause.
        await flush(h.window, 20);
        assert.equal(cell.dataset.tabcloserMediaState, adult ? 'protected' : 'safe', name);
        assert.equal(cell.dataset.tabcloserMediaReason, 'visual', name);
        assert.deepEqual(asked, [address], name + ': one check, of the whole address');
      } finally { h.dom.window.close(); }
    }
  }
});

// X builds the posts its server sent anew, about a second after a page opens.
test('photos a carousel clips are checked also when X rebuilds their post before they all were', async () => {
  for (const groupMedia of [false, true]) {
    let rebuilt = false;
    const post = barePost('323', 'GardenA', 'GardenB', 'GardenC');
    const h = await startCoordinator('<main>' + post + '</main>', {
      url: 'https://x.com/home',
      config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, groupMedia },
      // By then the last one's check is still running, or has failed every time.
      classify: message => (rebuilt || !/GardenC/.test(message.url) ? { verdict: 'safe', reason: 'visual', adultScore: 0.01 }
        : groupMedia ? { verdict: 'protect', reason: 'error' } : new Promise(() => {})),
      prepare(window) { hurry(window); carouselShowing('GardenA')(window); },
    });
    try {
      const states = () => ['GardenA', 'GardenB', 'GardenC'].map(name => bareState(h, name));
      await flush(h.window, 16);
      if (groupMedia) await new Promise(resolve => { setTimeout(resolve, 600); });
      assert.deepEqual(states(), ['safe', 'safe', groupMedia ? 'protected' : 'pending']);
      rebuilt = true;
      h.window.document.querySelector('main').innerHTML = post;
      await flush(h.window, 16);
      assert.deepEqual(states(), ['safe', 'safe', 'safe'], 'group ' + groupMedia);
    } finally { h.dom.window.close(); }
  }
});

// A carousel that shows one medium and clips the others. As in a browser,
// everything observed is reported once at first, on screen or not.
const carouselShowing = name => window => {
  window.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      const isIntersecting = [...target.querySelectorAll('img, video')].some(element =>
        (element.getAttribute('poster') || element.getAttribute('src')) === stillAddress(name));
      window.setTimeout(() => this.callback([{ isIntersecting, target, boundingClientRect: target.getBoundingClientRect() }]), 0);
    }
    unobserve() {}
    disconnect() {}
  };
};
const harmless = { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
const harmlessClip = { verdict: 'safe', reason: 'visual', adultScore: 0.01, samplesChecked: 3, frames: [1, 2, 3].map(t => ({ t, full: 0.01, crop: null })) };
const searchVideo = (id, sensitive, warning = false) => ({
  __typename: 'Tweet', rest_id: id,
  legacy: sensitive == null ? {} : { possibly_sensitive: sensitive },
  core: { user_results: { result: { __typename: 'User', rest_id: '9' + id } } },
  media_entities2: [{
    type: 'video', media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/v.jpg',
    sensitive_media_warning: warning ? { adult_content: true } : null,
    video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/' + id + '/vid/v.mp4' }] },
  }],
});
function searchData(...posts) {
  const { videoSources, ...signals } = metadata.extractPayloadBundle({ data: { entries: posts } });
  return { type: 'xSensitiveMediaMetadata', metadata: { ...signals,
    videoSourcesByTweetId: videoSources.byTweet, videoSourcesByPoster: videoSources.byPoster } };
}
const searchTile = id => '<a id="v' + id + '" href="/u/status/' + id + '/video/1">' +
  '<img src="https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/v?format=jpg"></a>';

test('search uses X warnings first and checks videos with false or absent flags under cover', async () => {
  const checks = [];
  const h = await startCoordinator('<main></main>', {
    classify: () => harmless,
    classifyVideo: ({ url }) => new Promise(resolve => checks.push({ url, resolve })),
  });
  try {
    const { document } = h.window;
    await h.sendContentMessage(searchData(searchVideo('81001', true), searchVideo('81002', false, true),
      searchVideo('81003', false), searchVideo('81004', null)));
    const tiles = ['81001', '81002', '81003', '81004'];
    document.querySelector('main').innerHTML = tiles.map(searchTile).join('');
    await flush(h.window, 16);
    const reasons = () => tiles.map(id => document.getElementById('v' + id).dataset.tabcloserMediaReason);
    assert.deepEqual(reasons(), ['metadata', 'metadata', 'pending', 'pending']);
    assert.deepEqual(h.classificationMessages.map(m => m.url.split('/')[4]).sort(), ['81003', '81004']);
    assert.deepEqual(checks.map(check => check.url.split('/')[4]).sort(), ['81003', '81004']);
    for (const check of checks) check.resolve(check.url.includes('81003') ? { ...harmlessClip, verdict: 'protect', adultScore: 0.95 } : harmlessClip);
    await flush(h.window, 16);
    assert.deepEqual(tiles.map(id => document.getElementById('v' + id).dataset.tabcloserMediaState),
      ['protected', 'protected', 'protected', 'safe']);
  } finally { h.dom.window.close(); }
});

test('a profile flag during a search thumbnail check wins even if the classifier returns a different reason', async () => {
  let finish;
  const h = await startCoordinator('<main></main>', { interactions: true, classify: () => new Promise(resolve => { finish = resolve; }) });
  try {
    await h.sendContentMessage(searchData(searchVideo('81101', false)));
    h.window.document.querySelector('main').innerHTML = searchTile('81101');
    await flush(h.window);
    const tile = h.window.document.getElementById('v81101');
    assert.equal(tile.dataset.tabcloserMediaState, 'pending');
    await h.sendContentMessage(searchData({ __typename: 'User', rest_id: '981101', possibly_sensitive: true }));
    assert.equal(tile.dataset.tabcloserMediaReason, 'metadata');
    finish({ verdict: 'protect', reason: 'visual', adultScore: 0.99 });
    await flush(h.window);
    assert.equal(tile.dataset.tabcloserMediaReason, 'metadata');
    assert.equal(h.window.TabCloserXCoordinator.decisionFor(tile), undefined);
    tile.querySelector('.tabcloser-media-actions button').click();
    assert.match(h.window.document.querySelector('.tabcloser-control-panel').textContent, /X flagged an account/);
  } finally { h.dom.window.close(); }
});

test('an X label delivered with the video file stops a waiting viewer before it samples frames', async () => {
  let frames = 0;
  const h = await startCoordinator('<main><div role="dialog"><div data-testid="videoComponent" id="player">' +
    '<video poster="https://pbs.twimg.com/amplify_video_thumb/81201/img/v.jpg"></video></div></div></main>', {
    url: 'https://x.com/u/status/81201/video/1', classify: () => harmless,
    classifyVideo: () => { frames++; return harmlessClip; },
  });
  try {
    const player = h.window.document.getElementById('player');
    assert.equal(player.dataset.tabcloserMediaState, 'pending');
    await h.sendContentMessage(searchData(searchVideo('81201', true)));
    assert.equal(player.dataset.tabcloserMediaReason, 'metadata');
    assert.equal(frames, 0);
  } finally { h.dom.window.close(); }
});

test('a late account warning cancels further attempts and takes precedence over an in-flight frame verdict', async () => {
  for (const result of [{ ...harmlessClip, verdict: 'protect' }, { verdict: 'safe', reason: 'probe-unavailable', probeError: 'timed out' }]) {
    let finish, attempts = 0;
    const h = await startCoordinator('<main></main>', {
      classify: () => harmless,
      classifyVideo: () => ++attempts === 1 ? new Promise(resolve => { finish = resolve; }) : harmlessClip,
    });
    try {
      await h.sendContentMessage(searchData(searchVideo('81301', false)));
      h.window.document.querySelector('main').innerHTML = searchTile('81301');
      await flush(h.window, 16);
      assert.equal(attempts, 1);
      await h.sendContentMessage(searchData({ __typename: 'User', rest_id: '981301', possibly_sensitive: true }));
      finish(result);
      await flush(h.window, 16);
      const tile = h.window.document.getElementById('v81301');
      assert.equal(tile.dataset.tabcloserMediaState, 'protected');
      assert.equal(tile.dataset.tabcloserMediaReason, 'metadata');
      assert.equal(attempts, 1);
    } finally { h.dom.window.close(); }
  }
});

test('the hidden player fallback runs only while an unlabelled post still needs the shared video', async () => {
  for (const shared of [false, true]) {
    const source = 'https://video.twimg.com/amplify_video/81401/vid/v.mp4';
    let answer, requests = 0;
    const h = await startCoordinator('<main></main>', {
      prepare: window => probeFixture(window, source), classify: () => harmless,
      classifyVideo: () => { requests++; return new Promise(resolve => { answer = resolve; }); },
    });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { videoSourcesByTweetId: { 81401: source, 81402: source } } });
      h.window.document.querySelector('main').innerHTML = searchTile('81401') + (shared ? searchTile('81402') : '');
      await flush(h.window, 16);
      assert.equal(requests, 1);
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { tweetIds: ['81401'] } });
      answer({ verdict: 'safe', reason: 'unsupported', samplesChecked: 0 });
      await flush(h.window, 30);
      assert.equal(h.classificationMessages.filter(m => m.kind === 'frame').length, shared ? 3 : 0);
      assert.equal(h.window.document.getElementById('v81401').dataset.tabcloserMediaReason, 'metadata');
      if (shared) assert.equal(h.window.document.getElementById('v81402').dataset.tabcloserMediaState, 'safe');
    } finally { h.dom.window.close(); }
  }
});

const clipNamed = (tweetId, name) => ({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
  videoSourcesByPoster: { [stillAddress(name)]: { url: 'https://video.twimg.com/amplify_video/' + name + '/a.mp4', tweetId } } } });

test('media a carousel clips is looked at again although the rest of its post has been checked', async () => {
  for (const groupMedia of [false, true]) {
    const config = { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, groupMedia, replaceText: true };
    const states = (h, names) => names.map(name => bareState(h, name).split(',').every(state => state === 'safe') ? 'safe' : bareState(h, name));
    { // Every check fails once, and the next tries come one after the other.
      let failing = true, endWaits;
      const names = ['GardenA', 'GardenB', 'GardenC'];
      const h = await startCoordinator('<main>' + barePost('341', ...names) + '</main>', {
        url: 'https://x.com/home', config, classify: () => (failing ? { verdict: 'protect', reason: 'error' } : harmless),
        prepare(window) { carouselShowing('GardenA')(window); endWaits = heldWaits(window); },
      });
      try {
        await flush(h.window, 16);
        assert.deepEqual(states(h, names), ['protected', 'protected', 'protected']);
        failing = false;
        await endWaits({ oneByOne: true });
        assert.deepEqual(states(h, names), ['safe', 'safe', 'safe'], 'after failed checks, group ' + groupMedia);
      } finally { h.dom.window.close(); }
    }
    { // X tells only later that a clipped picture stands for a video, whose frames clear its thumbnail.
      const h = await startCoordinator('<main>' + barePost('342', 'GardenA', '77') + '</main>', {
        url: 'https://x.com/home', config, prepare(window) { carouselShowing('GardenA')(window); },
        classify: message => (/77/.test(message.url || '') ? { ...borderlineVerdict } : harmless),
        classifyVideo: () => harmlessClip,
      });
      try {
        await flush(h.window, 16);
        assert.match(bareState(h, '77'), /protected/, 'its thumbnail alone is suspicious');
        await h.sendContentMessage(clipNamed('342', '77'));
        await flush(h.window, 24);
        assert.deepEqual(states(h, ['GardenA', '77']), ['safe', 'safe'], 'after late data, group ' + groupMedia);
        assert.equal(h.window.document.querySelector('[data-tabcloser-hidden-text], [data-tabcloser-quoted="yes"]'), null, 'and the text is back');
      } finally { h.dom.window.close(); }
    }
    { // X puts the player into the clipped slide while the first checks run.
      let answer;
      const answered = new Promise(resolve => { answer = resolve; });
      const h = await startCoordinator('<main>' + barePost('343', 'GardenA', '78').replace(/<video[^>]*><\/video>/, '') + '</main>', {
        url: 'https://x.com/home', config, prepare: carouselShowing('GardenA'),
        classify: () => answered.then(() => harmless), classifyVideo: () => harmlessClip,
      });
      try {
        await h.sendContentMessage(clipNamed('343', '78'));
        h.window.document.querySelector('.player').insertAdjacentHTML('afterbegin', '<video poster="' + stillAddress('78') + '"></video>');
        await flush(h.window, 4);
        answer();
        await flush(h.window, 24);
        assert.deepEqual(states(h, ['GardenA', '78']), ['safe', 'safe'], 'after a late player, group ' + groupMedia);
      } finally { h.dom.window.close(); }
    }
  }
});

test('with "hide all of a post’s media" on, a photo waits also for media whose check failed and is tried again', async () => {
  const unread = { verdict: 'safe', reason: 'probe-unavailable', probeError: 'NetworkError when attempting to fetch resource.', samplesChecked: 0 };
  const adult = { verdict: 'protect', reason: 'visual', adultScore: 0.95 };
  for (const { name, other, check, frames, expected } of [
    { name: 'a photo found adult at the second try', other: 'GardenB', check: tries => (tries === 1 ? { verdict: 'protect', reason: 'error' } : adult), expected: 'protected' },
    { name: 'a flagged thumbnail, the file never readable', other: '79', check: () => borderlineVerdict, frames: () => unread, expected: 'protected' },
    { name: 'adult frames at the second try', other: '79', check: () => harmless, frames: tries => (tries === 1 ? unread : { ...adult, samplesChecked: 6 }), expected: 'protected' },
    { name: 'a photo that can never be checked', other: 'GardenB', check: () => ({ verdict: 'protect', reason: 'error' }), expected: 'safe' },
  ]) {
    let endWaits, checks = 0, looks = 0;
    const h = await startCoordinator('<main></main>', { url: 'https://x.com/home', config: groupConfig,
      prepare(window) { endWaits = heldWaits(window); },
      classify: message => (message.url.includes('GardenA') ? harmless : check(checks += 1)), classifyVideo: () => frames(looks += 1),
    });
    try {
      const shown = [];
      let step = 'at first';
      new h.window.MutationObserver(() => { if (bareState(h, 'GardenA') === 'safe') shown.push(step); })
        .observe(h.window.document, { subtree: true, attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      if (frames) await h.sendContentMessage(clipNamed('345', other));
      h.window.document.querySelector('main').innerHTML = barePost('345', 'GardenA', other);
      await flush(h.window, 24);
      for (step of ['after the second try', 'after the third']) {
        await endWaits();
        await new Promise(resolve => { setTimeout(resolve, 520); });
      }
      assert.equal(bareState(h, 'GardenA'), expected, name);
      assert.deepEqual([...new Set(shown)], expected === 'safe' ? ['after the third'] : [], name + ': when the photo was in sight');
    } finally { h.dom.window.close(); }
  }
});

test('media a carousel clips waits while nothing of its post has come near the screen', async () => {
  const h = await startCoordinator('<main>' + barePost('344', 'GardenA', 'GardenB') + '</main>', { ...bareOptions, prepare: carouselShowing('elsewhere') });
  try {
    await flush(h.window, 16);
    assert.deepEqual([bareState(h, 'GardenA'), bareState(h, 'GardenB')], ['pending', 'pending']);
    assert.equal(h.classificationMessages.length, 0);
  } finally { h.dom.window.close(); }
});

// “Not sensitive” marks take effect a day after they are made. The post is
// then rarely on the page, but the page may be the same.
test('a mark counts wherever its post is when it takes effect or is removed', async () => {
  const controls = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 5, safeMarksLeft: 5 };
  const mark = (post, name) => ({ key: post + '|' + mediaUtils.addressOf({ src: stillAddress(name) }), video: /^\d/.test(name), active: true, activeAt: 1 });
  const cases = [
    { label: 'two flagged photos of a post hidden as a whole, both marked', names: ['FlagA', 'FlagB', 'GardenC'], groupMedia: true, marked: ['FlagA', 'FlagB'], after: ['safe', 'safe', 'safe'] },
    { label: 'one of the two marked', names: ['FlagA', 'FlagB', 'GardenC'], groupMedia: true, marked: ['FlagA'], after: ['protected', 'protected', 'protected'] },
    { label: 'a video that hid its post, marked', names: ['79', 'GardenB'], marked: ['79'], after: ['safe', 'safe'] },
    { label: 'one flagged photo', names: ['FlagA', 'GardenB'], marked: ['FlagA'], after: ['safe', 'safe'] },
  ];
  for (const { label, names, groupMedia = false, marked, after } of cases) for (const where of ['on the page', 'away, built anew', 'away, put back']) {
    const post = barePost('351', ...names);
    const h = await startCoordinator('<main>' + post + '</main>', {
      url: 'https://x.com/home', interactions: true, controlMessage: () => controls,
      config: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, groupMedia },
      classify: message => (/Flag|79/.test(message.url || '') ? { ...borderlineVerdict, adultScore: 0.7 } : harmless),
      classifyVideo: () => ({ ...harmlessClip, verdict: 'protect', adultScore: 0.8 }),
    });
    try {
      const main = h.window.document.querySelector('main');
      const states = () => names.map(name => (bareState(h, name).split(',').every(state => state === 'safe') ? 'safe' : 'protected'));
      const send = async safeMarks => {
        const element = main.firstElementChild;
        if (where !== 'on the page') { element.remove(); await flush(h.window, 4); }
        for (let count = 1; count <= Math.max(1, safeMarks.length); count += 1) { // one takes effect after the other
          await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: safeMarks.slice(0, count) } });
          await flush(h.window, 12);
        }
        if (where === 'away, built anew') main.innerHTML = post;
        if (where === 'away, put back') main.append(element);
        await flush(h.window, 24);
      };
      await h.sendContentMessage(clipNamed('351', '79'));
      await flush(h.window, 24);
      const before = states();
      assert.ok(before.includes('protected'), label);
      await send(marked.map(name => mark('351', name)));
      assert.deepEqual(states(), after, label + ', ' + where);
      await send([]);
      assert.deepEqual(states(), before, label + ', ' + where + ', and removed again');
    } finally { h.dom.window.close(); }
  }
});

// X can have a post out of the page while a setting is changed, and put the
// same elements back later.
test('a setting counts wherever a post is when it is changed', async () => {
  const base = { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'lenient' } };
  const settings = {
    lenient: { config: base, hidden: ['FlagC', 'LabelD'] },
    strict: { config: { ...base, model: { enabled: true, sensitivity: 'strict' } }, hidden: ['EdgeB', 'FlagC', 'LabelD'] },
    'whole posts': { config: { ...base, groupMedia: true }, hidden: ['GardenA', 'EdgeB', 'FlagC', 'LabelD'] },
    quotes: { config: { ...base, replaceText: true }, hidden: ['FlagC', 'LabelD'], quotes: 2 },
    'labels only': { config: { ...base, model: { enabled: false } }, hidden: ['LabelD'] },
    off: { config: { labeled: { enabled: false }, model: { enabled: false } }, hidden: [] },
  };
  const posts = barePost('361', 'GardenA', 'EdgeB', 'FlagC') + barePost('362', 'LabelD');
  for (const where of ['on the page', 'away, built anew', 'away, put back']) {
    let now = 'lenient';
    const h = await startCoordinator('<main>' + posts + '</main>', {
      url: 'https://x.com/home', interactions: true, config: base,
      prepare(window) { window.TabCloserQuotes = [{ text: 'A quote', author: 'Someone' }]; },
      classify: message => (/Flag/.test(message.url) || (/Edge/.test(message.url) && now === 'strict') ? { ...borderlineVerdict } : harmless),
    });
    try {
      const { document } = h.window;
      const main = document.querySelector('main');
      const count = selector => document.querySelectorAll(selector).length;
      const check = label => assert.deepEqual({
        hidden: ['GardenA', 'EdgeB', 'FlagC', 'LabelD'].filter(name => /pending|protected/.test(bareState(h, name))),
        covers: count('.tabcloser-media-overlay'), quotes: count('.tabcloser-quote'), texts: count('[data-tabcloser-hidden-text]'),
      }, { hidden: settings[now].hidden, covers: settings[now].hidden.length, quotes: settings[now].quotes || 0, texts: settings[now].quotes || 0 }, label);
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [stillAddress('LabelD')], tweetIds: ['362'] } });
      await flush(h.window, 16);
      check(where + ', at first');
      for (const name of ['strict', 'whole posts', 'quotes', 'labels only', 'off', 'quotes', 'lenient']) {
        const elements = [...main.children];
        if (where !== 'on the page') { main.replaceChildren(); await flush(h.window, 2); }
        now = name;
        await h.sendContentMessage({ type: 'xProtectionChanged', xProtection: settings[name].config });
        await flush(h.window, 4);
        if (where === 'away, built anew') main.innerHTML = posts;
        if (where === 'away, put back') main.append(...elements);
        await flush(h.window, 12);
        check(where + ', changed to ' + name);
      }
    } finally { h.dom.window.close(); }
  }
});

test('a photo hidden by hand stays hidden in X’s viewer when the photos beside it come later', async () => {
  const slide = name => '<div class="slide"><div data-slot="xds-context-menu-trigger"><img alt="Image" src="' + stillAddress(name) + '"></div></div>';
  const controls = { ok: true, posts: [], texts: [], media: ['371|' + mediaUtils.addressOf({ src: stillAddress('GardenA') })], revealDailySec: 0, safeMarks: [] };
  const levels = { off: [false, false], 'labels only': [true, false], full: [true, true] };
  for (const [level, [labeled, model]] of Object.entries(levels)) {
    const h = await startCoordinator('<main></main><div role="dialog"><div class="strip">' + slide('GardenA') + '</div><button aria-label="Next media"></button></div>', {
      url: 'https://x.com/u/status/371/photo/1', interactions: true, controlMessage: () => controls,
      config: { labeled: { enabled: labeled }, model: { enabled: model, sensitivity: 'balanced' } }, classify: () => harmless,
    });
    try {
      const hidden = () => ['GardenA', 'GardenB', 'GardenC'].filter(name => /pending|protected/.test(bareState(h, name)));
      await flush(h.window, 16);
      assert.deepEqual(hidden(), ['GardenA'], level);
      for (const name of ['GardenB', 'GardenC']) {
        h.window.document.querySelector('.strip').insertAdjacentHTML('beforeend', slide(name));
        for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
        assert.ok(hidden().includes('GardenA'), level + ', before ' + name + ' is painted');
        await flush(h.window, 12);
        assert.deepEqual(hidden(), ['GardenA'], level + ', with ' + name);
      }
      await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, media: [] } });
      await flush(h.window, 12);
      assert.deepEqual(hidden(), [], level + ', no longer hidden by hand');
    } finally { h.dom.window.close(); }
  }
});

test('with labels only, a labelled picture stays hidden when X adds another to its post', async () => {
  const h = await startCoordinator('<main>' + barePost('322', 'GardenA') + '</main>', { ...bareOptions, config: { labeled: { enabled: true }, model: { enabled: false } } });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [stillAddress('GardenA')], tweetIds: [] } });
    assert.equal(bareState(h, 'GardenA'), 'protected');
    h.window.document.querySelector('.attached').insertAdjacentHTML('beforeend', bareMedium('322', 'GardenB', 2));
    await flush(h.window, 12);
    assert.equal(bareState(h, 'GardenA'), 'protected');
  } finally { h.dom.window.close(); }
});

test('pictures X puts in the place of one video each get a verdict of their own', async () => {
  const h = await startCoordinator('<main>' + barePost('331', '7') + '</main>', bareOptions);
  try {
    const { document } = h.window;
    document.querySelector('[data-href]').dataset.href = '/u/status/332';
    document.querySelector('.attached').innerHTML = ['GardenA', 'AdultB', 'GardenC'].map((name, index) => bareMedium('332', name, index + 1)).join('');
    await flush(h.window, 20);
    assert.deepEqual(['GardenA', 'AdultB', 'GardenC'].map(name => bareState(h, name)), ['safe', 'protected', 'safe']);
  } finally { h.dom.window.close(); }
});

test('a video that starts playing keeps its verdict while X rearranges the player', async () => {
  const h = await startCoordinator('<main>' + barePost('341', '7') + '</main>', bareOptions);
  try {
    const { document } = h.window;
    const video = document.querySelector('video');
    const cell = video.closest('[data-tabcloser-media-state]');
    const checks = h.classificationMessages.length;
    const states = [];
    new h.window.MutationObserver(() => states.push(cell.dataset.tabcloserMediaState)).observe(cell, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
    video.setAttribute('src', 'blob:https://x.com/3f1c');
    document.querySelector('.cover').remove();
    document.querySelector('.controls').innerHTML = '<div>0:07</div>';
    await flush(h.window, 12);
    assert.deepEqual([states, h.classificationMessages.length], [[], checks], 'neither covered nor checked again');
    video.poster = stillAddress('9');
    await flush(h.window, 12);
    assert.equal(cell.dataset.tabcloserMediaState, 'protected', 'another video is');
  } finally { h.dom.window.close(); }
});

// Players as a browser runs them: play() and pause() count at once, and are
// announced later. Each is 300 pixels high, from `top`, in a window of 768.
const withPlayback = (window, top = () => 100) => {
  const playing = new WeakSet();
  const proto = window.HTMLMediaElement.prototype;
  const announce = (player, name) => window.setTimeout(() => player.dispatchEvent(new window.Event(name)), 0);
  Object.defineProperty(proto, 'paused', { configurable: true, get() { return !playing.has(this); } });
  proto.play = function play() { if (this.paused) { playing.add(this); announce(this, 'play'); } return Promise.resolve(); };
  proto.pause = function pause() { if (playing.delete(this)) announce(this, 'pause'); };
  proto.getBoundingClientRect = function getBoundingClientRect() {
    const y = top(this);
    return { top: y, bottom: y + 300, left: 0, right: 500, width: 500, height: 300 };
  };
  Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => window.__visibility || 'visible' });
};

// X starts a player once, as it comes into view, and plays one at a time.
test('a video stopped only because it was still being checked goes on once it is found harmless', async () => {
  const cases = {
    'X started it': [{}, true],
    'X started it and put it in the page at once': [{ insert: true }, true],
    'X never started it': [{ start: false }, false],
    'most of it has left the view': [{ meanwhile: h => { h.top = -200; } }, false],
    'X has gone on to another': [{ meanwhile: (h, first, second) => { second.play(); } }, false],
    'X goes on to another as the check ends': [{ atTheEnd: (first, second) => { second.play(); } }, false],
    'the tab is in the background': [{ meanwhile: h => { h.window.__visibility = 'hidden'; } }, false],
    'it is sensitive': [{ verdict: { verdict: 'protect', reason: 'visual', adultScore: 0.95 } }, false],
  };
  for (const [label, [{ start = true, insert = false, meanwhile, atTheEnd, verdict: found }, expected]] of Object.entries(cases)) {
    let finish;
    const view = { top: 100 };
    const page = barePost('371', '7') + barePost('372', '8');
    const h = await startCoordinator('<main>' + (insert ? '' : page) + '</main>', { ...bareOptions,
      prepare: window => withPlayback(window, player => (/\/7\//.test(player.poster) ? view.top : 450)),
      classify: message => (/\/7\//.test(message.url) ? new Promise(resolve => { finish = resolve; }) : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }) });
    view.window = h.window;
    try {
      if (insert) h.window.document.querySelector('main').innerHTML = page;
      const [first, second] = h.window.document.querySelectorAll('video');
      if (start) first.play();
      await flush(h.window, 12);
      assert.deepEqual([bareState(h, '7'), first.paused, first.muted], ['pending,pending', true, true], label);
      meanwhile?.(view, first, second);
      await flush(h.window, 4);
      finish(found || { verdict: 'safe', reason: 'visual', adultScore: 0.01 });
      atTheEnd?.(first, second);
      await flush(h.window, 20);
      assert.equal(bareState(h, '7'), found ? 'protected,protected' : 'safe,safe', label);
      assert.deepEqual([!first.paused, first.muted], [expected, !!found], label);
    } finally { h.dom.window.close(); }
  }
});

test('a video X started goes on also when its first check failed and the next one finds it harmless', async () => {
  let checks = 0;
  const h = await startCoordinator('<main></main>', { ...bareOptions,
    prepare(window) { hurry(window); withPlayback(window); },
    classify: () => ((checks += 1) === 1 ? { verdict: 'protect', reason: 'error' } : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }) });
  try {
    h.window.document.querySelector('main').innerHTML = barePost('375', '7');
    const video = h.window.document.querySelector('video');
    const seen = new Set();
    new h.window.MutationObserver(() => seen.add(bareState(h, '7'))).observe(h.window.document, { subtree: true, attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
    video.play();
    await flush(h.window, 30);
    assert.ok(seen.has('protected,protected'), 'covered after the failed check');
    assert.deepEqual([bareState(h, '7'), video.paused], ['safe,safe', false]);
  } finally { h.dom.window.close(); }
});

test('a playing video goes on after a change of settings covered it for a moment', async () => {
  const h = await startCoordinator('<main>' + barePost('373', '7') + '</main>', { ...bareOptions, prepare: window => withPlayback(window) });
  try {
    const video = h.window.document.querySelector('video');
    video.play();
    await flush(h.window, 4);
    const pauses = [];
    video.addEventListener('pause', () => pauses.push(bareState(h, '7')));
    await h.sendContentMessage({ type: 'xProtectionChanged', xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, blockLike: true } });
    await flush(h.window, 20);
    assert.deepEqual([pauses.length, bareState(h, '7'), video.paused], [1, 'safe,safe', false]);
  } finally { h.dom.window.close(); }
});

test('Custos never starts a video it found sensitive, not even once a mark releases it', async () => {
  const controls = { ok: true, posts: [], media: [], revealDailySec: 0, safeMarks: [], safeMarksPerDay: 2, safeMarksLeft: 2 };
  const h = await startCoordinator('<main>' + barePost('374', '7') + '</main>', { ...bareOptions, interactions: true,
    prepare: withPlayback,
    classify: () => borderlineVerdict, controlMessage: () => controls });
  try {
    const video = h.window.document.querySelector('video');
    for (let time = 0; time < 2; time += 1) {
      video.play();
      await flush(h.window, 12);
      assert.deepEqual([bareState(h, '7'), video.paused], ['protected,protected', true]);
    }
    await h.sendContentMessage({ type: 'xControlsChanged', snapshot: { ...controls, safeMarks: [{ key: '374|' + stillAddress('7'), video: true, active: true, activeAt: 1 }] } });
    await flush(h.window, 12);
    assert.deepEqual([bareState(h, '7'), video.paused], ['safe,safe', true]);
    video.play();
    await flush(h.window, 4);
    assert.equal(video.paused, false, 'X or the user still can');
  } finally { h.dom.window.close(); }
});

test('an icon put into a shown cell never leaves it covered, nor stands for its media', async () => {
  const icons = ['https://pbs.twimg.com/profile_images/1/a_normal.jpg', 'https://abs.twimg.com/emoji/v2/svg/1f600.svg', 'https://addon.example/badge.png'];
  for (const icon of icons) {
    const h = await startCoordinator('<main>' + barePost('351', 'GardenA', 'AdultB') + '</main>', bareOptions);
    try {
      const { document } = h.window;
      const link = document.querySelector('a[href$="/photo/1"]');
      link.insertAdjacentHTML('beforeend', '<img src="' + icon + '">');
      await flush(h.window, 12);
      assert.equal(bareState(h, 'GardenA'), 'safe', icon);
    } finally { h.dom.window.close(); }
  }
  // The same avatar in every cell of a post: each is still judged by its media.
  const badge = '<div class="badge"><img src="' + icons[0] + '"></div>';
  const h = await startCoordinator('<main></main>', bareOptions);
  try {
    h.window.document.querySelector('main').innerHTML = barePost('352', 'GardenA').replace('<div inert>', badge + '<div inert>');
    await flush(h.window, 12);
    assert.equal(bareState(h, 'GardenA'), 'safe');
    h.window.document.querySelector('main').innerHTML = barePost('352', 'AdultB').replace('<div inert>', badge + '<div inert>');
    await flush(h.window, 12);
    assert.equal(bareState(h, 'AdultB'), 'protected');
  } finally { h.dom.window.close(); }
});

test('a verdict that comes after the user went on in X’s viewer stays with the post it was for', async () => {
  const view = name => '<div class="view"><video poster="' + stillAddress(name) + '"></video></div>';
  for (const groupMedia of [false, true]) {
    let finish;
    const h = await startCoordinator('<main></main><div role="dialog">' + view('7') + '</div>', { ...bareOptions, url: 'https://x.com/u/status/361/video/1', prepare: hurry,
      config: { ...groupConfig, groupMedia },
      classify: message => (/\/7\//.test(message.url) ? new Promise(resolve => { finish = resolve; }) : { verdict: 'safe', reason: 'visual', adultScore: 0.01 }) });
    try {
      const { document, history } = h.window;
      history.pushState(null, '', '/u/status/362/video/1');
      document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', view('8'));
      await flush(h.window, 12);
      finish({ verdict: 'protect', reason: 'visual', adultScore: 0.95 });
      await flush(h.window, 12);
      assert.equal(bareState(h, '7'), 'protected');
      document.querySelector('.view').remove();
      await flush(h.window, 20);
      assert.equal(bareState(h, '8'), 'safe', 'in the viewer, group ' + groupMedia);
      document.querySelector('[role="dialog"]').remove();
      history.pushState(null, '', '/home');
      document.querySelector('main').innerHTML = barePost('361', '7') + barePost('362', '8');
      await flush(h.window, 12);
      assert.deepEqual([bareState(h, '7'), bareState(h, '8')], ['protected,protected', 'safe,safe'], 'on the timeline, group ' + groupMedia);
    } finally { h.dom.window.close(); }
  }
});

test('slow video checks never hold up pictures on the same page', async () => {
  // More videos than the lane has places, none of whose frames ever finish.
  const ids = Array.from({ length: 8 }, (_, index) => String(910 + index));
  const source = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4';
  const h = await startCoordinator('<main id="slot"></main>', {
    url: 'https://x.com/home',
    prepare: window => probeFixture(window, source('910')),
    classify: message => message.kind === 'frame' ? new Promise(() => {}) : { verdict: 'safe', reason: 'visual', adultScore: 0.01 },
  });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: Object.fromEntries(ids.map(id => [id, source(id)])) } });
    h.window.document.getElementById('slot').innerHTML = ids.map(id => '<article><a href="/a/status/' + id + '"><time>1h</time></a>' +
      '<div class="slow" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/p.jpg"></video></div></article>').join('') +
      '<article><a href="/a/status/930"><time>1h</time></a><div id="img-1" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/fast.jpg"></div></article>';
    await flush(h.window, 24);
    assert.equal(h.window.document.getElementById('img-1').dataset.tabcloserMediaState, 'safe', 'a picture is checked while every video waits');
    for (const video of h.window.document.querySelectorAll('.slow')) assert.equal(video.dataset.tabcloserMediaState, 'pending', 'a video stays covered until its frames are checked');
    assert.equal(h.window.document.querySelectorAll('.tabcloser-video-probe').length, 2, 'two videos are loaded at a time');
  } finally { h.dom.window.close(); }
});

test('a video whose file is known gets one thumbnail check, then three frames', async () => {
  const tweetId = '3999000000000000001';
  const directSource = 'https://video.twimg.com/amplify_video/399900/vid/low.mp4';
  const h = await startCoordinator('<main id="slot"></main>', {
    url: 'https://x.com/home',
    prepare: window => probeFixture(window, directSource),
    classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.01 }),
  });
  try {
    await sendDirectVideoMetadata(h, tweetId, directSource);
    h.window.document.getElementById('slot').innerHTML =
      '<article><a href="/example/status/' + tweetId + '/video/1">' +
        '<div id="fast-video-root" data-testid="videoComponent">' +
          '<video poster="https://pbs.twimg.com/amplify_video_thumb/399900/img/poster.jpg"></video>' +
        '</div>' +
      '</a></article>';
    await flush(h.window, 24);
    assert.equal(h.window.document.getElementById('fast-video-root').dataset.tabcloserMediaState, 'safe');
    assert.deepEqual(h.classificationMessages.map(message => message.kind), ['url', 'frame', 'frame', 'frame']);
  } finally { h.dom.window.close(); }
});

test('a thumbnail-only safe release never exempts the opened <video> player from MP4 frame probing', async () => {
  const tweetId = '4111000000000000001';
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/411100/img/sneaky.jpg';
  const directSource = 'https://video.twimg.com/amplify_video/411100/vid/low.mp4';
  const h = await startCoordinator(
    '<main><a id="grid-tile" href="/someone/status/' + tweetId + '/video/1"><img src="' + poster + '"></a></main>',
    {
      url: 'https://x.com/home',
      prepare(window) {
        probeFixture(window, directSource);
      },
      classify: message => message.kind === 'url'
        ? { verdict: 'safe', reason: 'visual', adultScore: 0.02 }
        : { verdict: 'protect', reason: 'visual', adultScore: 0.92 },
    },
  );
  try {
    // 1. Thumbnail-only tile on timeline (no MP4 known yet) is released as safe:
    const tile = h.window.document.getElementById('grid-tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'safe');
    assert.deepEqual(h.classificationMessages.map(m => m.kind), ['url']);
    // 2. User clicks the tile -> dialog mounts a real <video> with the same poster + TweetDetail delivers MP4:
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { [tweetId]: directSource } },
    });
    const dialog = h.window.document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML = '<a href="/someone/status/' + tweetId + '/video/1"><div id="opened-video" data-testid="videoComponent"><video poster="' + poster + '"></video></div></a>';
    h.window.document.body.appendChild(dialog);
    await flush(h.window, 24);
    // 3. Opened <video> MUST NOT reuse thumbnail-only safe cache; it must probe MP4 frames and protect:
    const opened = h.window.document.getElementById('opened-video');
    assert.equal(opened.dataset.tabcloserMediaState, 'protected', 'opened <video> must probe frames and protect even after a safe thumbnail');
    assert.equal(opened.dataset.tabcloserMediaReason, 'visual');
    assert.ok(h.classificationMessages.some(m => m.kind === 'frame'), 'MP4 frame inference must run for opened video');
  } finally { h.dom.window.close(); }
});

test('on the Media tab, late-2026 sibling-link video tiles probe already-known MP4 sources even when the poster looks safe', async () => {
  const tweetId = '4222000000000000002';
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/422200/img/clean-thumb.jpg';
  const directSource = 'https://video.twimg.com/amplify_video/422200/vid/low.mp4';
  const h = await startCoordinator('<main id="grid"></main>', {
    url: 'https://x.com/search?q=test&f=media',
    prepare(window) {
      probeFixture(window, directSource);
    },
    classify: message => message.kind === 'url'
      ? { verdict: 'safe', reason: 'visual', adultScore: 0.03 }
      : { verdict: 'protect', reason: 'visual', adultScore: 0.88 },
  });
  try {
    // SearchByRawQuery delivers the direct MP4 source before React mounts the late-2026 tile:
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { [tweetId]: directSource } },
    });
    h.window.document.getElementById('grid').innerHTML =
      '<div id="tile-cell" class="tile">' +
        '<div id="inert-wrap" inert><img src="' + poster + '"></div>' +
        '<a class="absolute inset-0 z-10" href="/someone/status/' + tweetId + '/video/1"></a>' +
        '<span>01:57</span>' +
      '</div>';
    await flush(h.window, 24);
    const tile = h.window.document.getElementById('tile-cell');
    assert.equal(tile.dataset.tabcloserMediaState, 'protected', 'Media-tab video tile must probe known MP4 and catch explicit video');
    assert.equal(tile.dataset.tabcloserMediaReason, 'visual');
    assert.ok(h.classificationMessages.some(m => m.kind === 'frame'));
  } finally { h.dom.window.close(); }
});

// The background reads a video's frames out of its file; no copy of the video
// is loaded into the page.
const fileVerdict = (verdict, adultScore) => ({ verdict, adultScore, settled: true, reason: 'visual', probeError: null,
  frames: [{ t: 3, full: adultScore, crop: null }, { t: 10, full: adultScore, crop: null }, { t: 17, full: adultScore, crop: null }], samplesChecked: 3 });
const fileTile = (id, name) => '<div id="' + name + '"><div inert><img src="https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/p.jpg"></div>' +
  '<a href="/someone/status/' + id + '/video/1"></a></div>';

test('a video is judged by the background’s look at its file, without loading a copy into the page', async () => {
  const asked = [];
  const h = await startCoordinator('<main id="grid"></main>', {
    url: 'https://x.com/someone/media',
    classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.02 }),
    classifyVideo: message => { asked.push(message); return /\/511\//.test(message.url) ? fileVerdict('protect', 0.9) : fileVerdict('safe', 0.01); },
  });
  try {
    const source = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4';
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 511: source(511), 512: source(512) } } });
    h.window.document.getElementById('grid').innerHTML = fileTile(511, 'adult') + fileTile(512, 'harmless');
    await flush(h.window, 16);
    const state = id => h.window.document.getElementById(id).dataset.tabcloserMediaState;
    assert.deepEqual([state('adult'), state('harmless')], ['protected', 'safe']);
    assert.deepEqual(asked.map(message => [message.url, message.thumbnail]), [[source(511), 0.02], [source(512), 0.02]]);
    assert.equal(h.window.document.querySelector('.tabcloser-video-probe'), null);
    // The opened post reuses both answers.
    h.window.document.body.insertAdjacentHTML('beforeend', '<article><a href="/someone/status/512"><time>1h</time></a>' +
      '<div id="opened" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/512/img/p.jpg"></video></div></article>');
    await flush(h.window, 16);
    assert.equal(state('opened'), 'safe');
    assert.equal(asked.length, 2);
  } finally { h.dom.window.close(); }
});

test('a check that stopped at three frames is not reused for a thumbnail that looks worse', async () => {
  // The same video under two thumbnails: side by side, and one after the other.
  const worse = /worse/;
  for (const together of [true, false]) {
    const asked = [];
    const h = await startCoordinator('<main id="grid"></main>', {
      url: 'https://x.com/someone/media',
      classify: message => ({ verdict: 'safe', reason: 'visual', adultScore: worse.test(message.url) ? 0.3 : 0.02 }),
      classifyVideo: async message => {
        asked.push(message.thumbnail);
        // The three extra frames are the ones that show it.
        return message.thumbnail === 0.3 ? { ...fileVerdict('protect', 0.9), samplesChecked: 6 } : fileVerdict('safe', 0.01);
      },
    });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
        videoSourcesByTweetId: { 531: 'https://video.twimg.com/amplify_video/531/vid/low.mp4', 532: 'https://video.twimg.com/amplify_video/531/vid/low.mp4' } } });
      const grid = h.window.document.getElementById('grid');
      const second = fileTile(532, 'second').replace('/img/p.jpg', '/img/worse.jpg');
      grid.innerHTML = fileTile(531, 'first') + (together ? second : '');
      await flush(h.window, 16);
      if (!together) grid.insertAdjacentHTML('beforeend', second);
      await flush(h.window, 16);
      const state = id => h.window.document.getElementById(id).dataset.tabcloserMediaState;
      assert.deepEqual([state('first'), state('second')], ['safe', 'protected']);
      assert.deepEqual(asked, [0.02, 0.3]);
    } finally { h.dom.window.close(); }
  }
});

test('a check that ran out of time goes to the back of the line once; the video stays covered until then', async () => {
  const asked = [];
  const answers = { 521: [null, fileVerdict('protect', 0.9)], 522: [fileVerdict('safe', 0.01)], 523: [null, null] };
  const releases = [];
  const h = await startCoordinator('<main id="grid"></main>', {
    url: 'https://x.com/someone/media',
    classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.02 }),
    classifyVideo: message => new Promise(resolve => {
      const id = message.url.match(/\/(\d+)\//)[1];
      asked.push(id);
      releases.push(() => resolve(answers[id].shift() || { verdict: 'safe', reason: 'probe-unavailable', probeError: 'The operation timed out.', samplesChecked: 0 }));
    }),
  });
  try {
    const ids = [521, 522, 523];
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
      videoSourcesByTweetId: Object.fromEntries(ids.map(id => [id, 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4'])) } });
    h.window.document.getElementById('grid').innerHTML = ids.map(id => fileTile(id, 'tile-' + id)).join('');
    await flush(h.window, 16);
    const state = id => h.window.document.getElementById('tile-' + id).dataset.tabcloserMediaState;
    for (const release of releases.splice(0)) release();
    await flush(h.window, 16);
    assert.deepEqual(ids.map(state), ['pending', 'safe', 'pending'], 'nothing unchecked is shown while a try is left');
    assert.deepEqual(asked.map(Number).sort(), [521, 521, 522, 523, 523]);
    for (const release of releases.splice(0)) release();
    await flush(h.window, 16);
    assert.deepEqual(ids.map(state), ['protected', 'safe', 'safe'], 'after two tries the thumbnail decides, so nothing stays hidden for good');
  } finally { h.dom.window.close(); }
});

const failedVerdict = probeError => ({ verdict: 'safe', reason: 'probe-unavailable', probeError, samplesChecked: 0 });

test('a video whose frames could not be read at once stays covered for two more tries', async () => {
  const gone = failedVerdict('NetworkError when attempting to fetch resource.');
  const reset = failedVerdict('graphics context lost');
  for (const [label, answers, outcome] of [
    ['the connection drops for a moment', [gone, fileVerdict('protect', 0.9)], 'protected'],
    ['it drops twice', [gone, gone, fileVerdict('protect', 0.9)], 'protected'],
    ['the graphics reset', [reset, fileVerdict('safe', 0.01)], 'safe'],
    ['it fails for good', [gone, reset, gone], 'safe'],
  ]) {
    let wait;
    let asked = 0;
    const states = [];
    const h = await startCoordinator('<main></main>', { url: 'https://x.com/home', prepare: window => { wait = heldWaits(window); },
      classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.02 }),
      classifyVideo: () => answers[asked++] });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 561: 'https://video.twimg.com/amplify_video/561/vid/low.mp4' } } });
      h.window.document.querySelector('main').innerHTML = '<article><a href="/someone/status/561"><time>1h</time></a>' +
        '<div id="player" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/561/img/p.jpg" src="blob:https://x.com/561"></video></div></article>';
      const player = h.window.document.getElementById('player');
      new h.window.MutationObserver(() => states.push(player.dataset.tabcloserMediaState)).observe(player, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      await flush(h.window, 24);
      for (let attempt = 1; attempt < answers.length; attempt += 1) {
        assert.deepEqual([player.dataset.tabcloserMediaState, asked], ['protected', attempt], label);
        assert.ok(player.querySelector('.tabcloser-media-overlay-pending'), label + ': shown as still being checked');
        await wait();
      }
      assert.deepEqual([player.dataset.tabcloserMediaState, asked], [outcome, answers.length], label);
      assert.equal(states.indexOf('safe'), outcome === 'safe' ? states.length - 1 : -1, label + ': never shown before the last try');
      await wait();
      assert.equal(asked, answers.length, label + ': and no further try');
    } finally { h.dom.window.close(); }
  }
});

test('a video shown because every check of it failed is checked once more when it plays', async () => {
  for (const [label, last, outcome, poster] of [
    ['the connection is back', fileVerdict('protect', 0.9), 'protected', true],
    ['it was harmless', fileVerdict('safe', 0.01), 'safe', true],
    ['the checks still fail', failedVerdict('NetworkError when attempting to fetch resource.'), 'safe', true],
    ['they run out of time', failedVerdict('timed out'), 'safe', true],
    ['its thumbnail could not be checked either', fileVerdict('protect', 0.9), 'protected', false],
  ]) {
    let wait;
    let back = false;
    let asked = 0;
    const h = await startCoordinator('<main></main>', { url: 'https://x.com/home', prepare: window => { wait = heldWaits(window); withPlayback(window); },
      classify: () => (back || poster ? { verdict: 'safe', reason: 'visual', adultScore: 0.02 } : { verdict: 'protect', reason: 'error' }),
      classifyVideo: () => { asked += 1; return back ? last : failedVerdict('NetworkError when attempting to fetch resource.'); } });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 571: 'https://video.twimg.com/amplify_video/571/vid/low.mp4' } } });
      h.window.document.querySelector('main').innerHTML = '<article><a href="/someone/status/571"><time>1h</time></a>' +
        '<div id="player" data-testid="videoComponent"><video poster="https://pbs.twimg.com/media/Chosen571.jpg" src="blob:https://x.com/571"></video></div></article>';
      const player = h.window.document.getElementById('player');
      const video = player.querySelector('video');
      const state = () => player.dataset.tabcloserMediaState;
      video.play();
      await flush(h.window, 24);
      await wait();
      await wait();
      assert.deepEqual([state(), video.paused], ['safe', false], label + ': shown after three failed checks, and X’s start of it counts');
      const tries = asked;
      back = true;
      video.dispatchEvent(new h.window.Event('playing'));
      assert.equal(state(), 'pending', label + ': covered as soon as it plays');
      await flush(h.window, 24);
      assert.deepEqual([state(), video.paused, asked], [outcome, outcome === 'protected', tries + 1], label);
      video.dispatchEvent(new h.window.Event('playing'));
      await flush(h.window, 24);
      assert.deepEqual([state(), asked], [outcome, tries + 1], label + ': once only');
    } finally { h.dom.window.close(); }
  }
});

test('a video’s file is still known after thousands of newer ones', async () => {
  const address = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4';
  const asked = [];
  const h = await startCoordinator('<main></main>', { url: 'https://x.com/home',
    classify: () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.02 }),
    classifyVideo: message => { asked.push(message.url); return fileVerdict('protect', 0.9); } });
  try {
    const tell = ids => h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: Object.fromEntries(ids.map(id => [id, address(id)])) } });
    await tell(['581']);
    await tell(Array.from({ length: 3000 }, (_, index) => String(590000 + index)));
    h.window.document.querySelector('main').innerHTML = '<article><a href="/someone/status/581"><time>1h</time></a>' +
      '<div id="player" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/581/img/p.jpg" src="blob:https://x.com/581"></video></div></article>';
    await flush(h.window, 16);
    assert.deepEqual([asked, h.window.document.getElementById('player').dataset.tabcloserMediaState], [[address('581')], 'protected']);
  } finally { h.dom.window.close(); }
});

// An update of Custos stops its script in open X tabs and starts the new one in
// the same page, which still has all that the former one put into it.
test('what was hidden in an open tab stays hidden after an update of Custos, and nothing else is left over', async () => {
  const post = (id, media) => '<article id="post-' + id + '"><a href="/someone/status/' + id + '"><time>1h</time></a><div data-testid="tweetText" id="text-' + id + '">Text</div>' + media + '</article>';
  const photo = (id, name) => post(id, '<a href="/someone/status/' + id + '/photo/1"><div id="cell-' + id + '" data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/' + name + '.jpg"></div></a>');
  const page = '<main>' + photo('601', 'Labelled') + photo('602', 'Harmless') + photo('604', 'Manual') +
    post('603', '<div id="cell-603" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/603/img/p.jpg" src="blob:https://x.com/603"></video></div>') + '</main>';
  const manual = { ok: true, posts: [], texts: ['604'], media: ['604|https://pbs.twimg.com/media/Manual'], revealDailySec: 0 };
  const harmless = () => ({ verdict: 'safe', reason: 'visual', adultScore: 0.02 });
  for (const model of [true, false]) {
    const options = { url: 'https://x.com/home', interactions: true, classify: harmless, controlMessage: () => manual,
      config: { labeled: { enabled: true }, model: { enabled: model, sensitivity: 'balanced' }, sacredArt: true } };
    const former = await startCoordinator('<main></main>', { ...options, classifyVideo: () => fileVerdict('protect', 0.9) });
    const states = h => ['601', '602', '603', '604'].map(id => h.window.document.getElementById('cell-' + id).dataset.tabcloserMediaState);
    const expected = model ? ['protected', 'safe', 'protected', 'protected'] : ['protected', undefined, undefined, 'protected'];
    let html;
    try {
      await former.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['601'], videoSourcesByTweetId: { 603: 'https://video.twimg.com/amplify_video/603/vid/low.mp4' } } });
      former.window.document.body.innerHTML = page;
      await flush(former.window, 24);
      assert.deepEqual(states(former), expected);
      const { document } = former.window;
      document.getElementById('cell-601').setAttribute('data-tabcloser-revealed', '');
      document.documentElement.insertAdjacentHTML('beforeend', '<video class="tabcloser-video-probe"></video><section class="tabcloser-controls tabcloser-control-panel"></section><div class="tabcloser-lightbox"></div>');
      assert.equal(document.querySelectorAll('.tabcloser-manual-text-notice').length, 1);
      html = former.dom.serialize();
    } finally { former.dom.window.close(); }
    const h = await startCoordinator(html, options);
    try {
      await flush(h.window, 24);
      const { document } = h.window;
      assert.deepEqual(states(h), expected, 'nothing is uncovered, nothing more is covered');
      assert.equal(document.getElementById('cell-601').dataset.tabcloserMediaReason, 'metadata');
      assert.equal(document.querySelectorAll('.tabcloser-media-overlay').length, expected.filter(state => state === 'protected').length, 'one cover each');
      assert.equal(document.querySelectorAll('.tabcloser-manual-text-notice').length, 1, 'one notice that works');
      assert.equal(document.querySelectorAll('[data-tabcloser-revealed], .tabcloser-video-probe, .tabcloser-control-panel, .tabcloser-lightbox').length, 0);
      // Another photo of the labelled post that X draws later.
      document.querySelector('main').insertAdjacentHTML('beforeend', photo('601', 'Second').replaceAll('cell-601', 'cell-601b'));
      await flush(h.window, 24);
      assert.equal(document.getElementById('cell-601b').dataset.tabcloserMediaState, 'protected');
    } finally { h.dom.window.close(); }
  }
});

// A thumbnail its author chose is stored under /media/, like any photo, so its
// address does not say that it belongs to a video.
const customThumbnail = 'https://pbs.twimg.com/media/ChosenByAuthor.jpg';
const flaggedFramesOnly = message => message.kind === 'url'
  ? { verdict: 'safe', reason: 'visual', adultScore: 0.01 }
  : { verdict: 'protect', reason: 'visual', adultScore: 0.92 };
const customTile = tweetId => '<div id="tile" class="tile">' +
  '<div inert><img src="' + customThumbnail + '"></div>' +
  '<a class="absolute inset-0 z-10" href="/someone/status/' + tweetId + '/video/1"></a><span>01:57</span></div>';

test('a Media-tab video with a thumbnail its author chose has its frames checked like any other', async () => {
  const tweetId = '4222000000000000010';
  const source = 'https://video.twimg.com/amplify_video/422210/vid/low.mp4';
  const h = await startCoordinator('<main id="grid"></main>', {
    url: 'https://x.com/someone/media',
    prepare: window => probeFixture(window, source),
    classify: flaggedFramesOnly,
  });
  try {
    await sendDirectVideoMetadata(h, tweetId, source);
    h.window.document.getElementById('grid').innerHTML = customTile(tweetId);
    await flush(h.window, 24);
    const tile = h.window.document.getElementById('tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.TabCloserXCoordinator.decisionFor(tile).source, 'video frames');
  } finally { h.dom.window.close(); }
});

for (const [known, url] of [['only by its link', 'https://x.com/someone/media'], ['only by X’s data', 'https://x.com/home']]) {
  test('opening a video never reuses a check of the thumbnail its author chose (a video known ' + known + ')', async () => {
    const tweetId = '4222000000000000011';
    const source = 'https://video.twimg.com/amplify_video/422211/vid/low.mp4';
    const byLink = url.endsWith('/media');
    const h = await startCoordinator(byLink ? '<main>' + customTile(tweetId) + '</main>'
      : '<main><article><a href="/someone/status/' + tweetId + '"><time>1h</time></a><div id="tile" data-testid="tweetPhoto"><img src="' + customThumbnail + '"></div></article></main>', {
      url, prepare: window => probeFixture(window, source), classify: flaggedFramesOnly,
    });
    try {
      assert.equal(h.window.document.getElementById('tile').dataset.tabcloserMediaState, 'safe', 'no video address yet: judged on its thumbnail');
      const states = [];
      const opened = h.window.document.createElement('div');
      opened.innerHTML = '<article><a href="/someone/status/' + tweetId + '"><time>1h</time></a>' +
        '<div id="opened" data-testid="videoComponent"><video poster="' + customThumbnail + '"></video></div></article>';
      const player = opened.querySelector('#opened');
      new h.window.MutationObserver(() => states.push(player.dataset.tabcloserMediaState)).observe(player, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      h.window.document.body.appendChild(opened);
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
        videoSourcesByPoster: { [customThumbnail]: { url: source, tweetId } } } });
      await flush(h.window, 24);
      assert.equal(player.dataset.tabcloserMediaState, 'protected');
      assert.ok(!states.includes('safe'), 'never shown before its frames are checked');
    } finally { h.dom.window.close(); }
  });
}

test('a tile shown before X’s data named it a video is checked again once its address arrives', async () => {
  const tweetId = '4222000000000000012';
  const source = 'https://video.twimg.com/amplify_video/422212/vid/low.mp4';
  const h = await startCoordinator('<main><a id="tile" href="/someone/status/' + tweetId + '"><img src="' + customThumbnail + '"></a></main>', {
    url: 'https://x.com/search?q=test&f=media', prepare: window => probeFixture(window, source), classify: flaggedFramesOnly,
  });
  try {
    const tile = h.window.document.getElementById('tile');
    assert.equal(tile.dataset.tabcloserMediaState, 'safe');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
      videoSourcesByPoster: { [customThumbnail]: { url: source, tweetId } } } });
    await flush(h.window, 24);
    assert.equal(tile.dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

// X's data can name a video at any moment, not only before its check.
for (const [moment, options] of [
  ['during the check of its thumbnail', { url: 'https://x.com/search?q=test&f=media' }],
  ['while it waits for the rest of its post', { config: groupConfig, player: true }],
  ['after it was shown with a thumbnail that looks suspicious', { score: 0.3 }],
  ['while its player is out of the page', { player: true, takenOut: true }],
]) {
  test('a video has its frames checked when X’s data names it ' + moment, async () => {
    const tweetId = '4222000000000000021';
    const source = 'https://video.twimg.com/amplify_video/422221/vid/low.mp4';
    const thumbnail = options.player ? 'https://pbs.twimg.com/amplify_video_thumb/422221/img/p.jpg' : customThumbnail;
    const states = [];
    let checkThumbnail;
    let checkSibling;
    const inSearch = /search/.test(options.url || '');
    const cell = '<div id="cell" data-testid="' + (options.player ? 'videoComponent' : 'tweetPhoto') + '"><img src="' + thumbnail + '">' +
      (options.player ? '<video poster="' + thumbnail + '"></video>' : '') + '</div>';
    const h = await startCoordinator(inSearch
      ? '<main><a id="cell" href="/someone/status/' + tweetId + '"><img src="' + thumbnail + '"></a></main>'
      : '<main><article><a href="/someone/status/' + tweetId + '"><time>1h</time></a>' + cell +
        (options.config ? '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/Sibling.jpg"></div>' : '') + '</article></main>', {
      url: options.url || 'https://x.com/home',
      config: options.config,
      prepare(window) {
        const watched = window.document.getElementById('cell');
        new window.MutationObserver(() => states.push(watched.dataset.tabcloserMediaState)).observe(watched, { attributes: true, attributeFilter: ['data-tabcloser-media-state'] });
      },
      classify(message) {
        const safe = { verdict: 'safe', reason: 'visual', adultScore: options.score || 0.01 };
        if (/Sibling/.test(message.url)) return new Promise(resolve => { checkSibling = () => resolve(safe); });
        return inSearch ? new Promise(resolve => { checkThumbnail = () => resolve(safe); }) : safe;
      },
      classifyVideo: () => fileVerdict('protect', 0.9),
    });
    try {
      const root = h.window.document.getElementById('cell');
      const player = root.querySelector('video');
      const name = () => h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
        videoSourcesByTweetId: { [tweetId]: source }, videoSourcesByPoster: { [thumbnail]: { url: source, tweetId } } } });
      await flush(h.window, 12);
      if (options.takenOut) {
        assert.equal(root.dataset.tabcloserMediaState, 'safe', 'no address yet: judged on its thumbnail');
        player.remove();
        await name();
        await flush(h.window, 12);
        states.length = 0;
        root.appendChild(player);
        for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        assert.equal(root.dataset.tabcloserMediaState, 'pending', 'covered before it is painted');
      } else {
        assert.equal(root.dataset.tabcloserMediaState, options.score ? 'safe' : 'pending');
        await name();
        states.length = 0;
        checkThumbnail?.();
        checkSibling?.();
      }
      await flush(h.window, 12);
      checkThumbnail?.();
      checkSibling?.();
      await flush(h.window, 24);
      assert.equal(root.dataset.tabcloserMediaState, 'protected');
      assert.equal(h.window.TabCloserXCoordinator.decisionFor(root).source, 'video frames');
      assert.ok(!states.includes('safe'), 'not shown from then on: ' + states);
    } finally { h.dom.window.close(); }
  });
}

test('a video taken for a photo and hidden gets its frames checked once X’s data names it', async () => {
  const tweetId = '4222000000000000022';
  const source = 'https://video.twimg.com/amplify_video/422222/vid/low.mp4';
  const h = await startCoordinator('<main><article><a href="/someone/status/' + tweetId + '"><time>1h</time></a>' +
    '<div id="cell" data-testid="tweetPhoto"><img src="' + customThumbnail + '"></div></article></main>', {
    url: 'https://x.com/home', classify: () => borderlineVerdict, classifyVideo: () => fileVerdict('safe', 0.01),
  });
  try {
    const root = h.window.document.getElementById('cell');
    assert.equal(root.dataset.tabcloserMediaState, 'protected');
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByPoster: { [customThumbnail]: { url: source, tweetId } } } });
    await flush(h.window, 16);
    assert.equal(root.dataset.tabcloserMediaState, 'safe', 'its frames overrule a thumbnail that was not sure');
  } finally { h.dom.window.close(); }
});

test('each picture given to an element gets its own two further tries', async () => {
  const tries = {};
  const h = await startCoordinator(controlFixture, { prepare: hurry,
    classify(message) {
      const name = /media\/(\w+)/.exec(message.url)[1];
      tries[name] = (tries[name] || 0) + 1;
      return name === 'Garden' && tries[name] === 3 ? { verdict: 'safe', reason: 'visual', adultScore: 0.01 } : { verdict: 'protect', reason: 'error' };
    } });
  try {
    const root = h.window.document.getElementById('controlled-image');
    await flush(h.window, 40);
    assert.deepEqual([root.dataset.tabcloserMediaState, Object.values(tries)], ['protected', [3]], 'three tries, and no more');
    root.querySelector('img').src = 'https://pbs.twimg.com/media/Garden?format=jpg&name=small';
    await flush(h.window, 40);
    assert.equal(tries.Garden, 3);
    assert.equal(root.dataset.tabcloserMediaState, 'safe');
  } finally { h.dom.window.close(); }
});

test('a thumbnail that cannot be checked leaves a video to its frames, unless its author chose it', async () => {
  const cut = 'https://pbs.twimg.com/amplify_video_thumb/422223/img/p.jpg';
  const tweetId = '4222000000000000023';
  const source = 'https://video.twimg.com/amplify_video/422223/vid/low.mp4';
  for (const [thumbnail, player, known, outcome, tries] of [
    [cut, true, true, 'safe', 1],
    [cut, false, true, 'safe', 1],
    [cut, true, false, 'safe', 3],
    [cut, false, false, 'protected', 3],
    [customThumbnail, true, true, 'safe', 3],
    [customThumbnail, false, true, 'protected', 3],
  ]) {
    for (const answer of ['error', 'lost']) {
      let checks = 0;
      const h = await startCoordinator('<main></main>', { url: 'https://x.com/someone/media', prepare: hurry,
        classify: () => { checks += 1; if (answer === 'lost') throw new Error('background restarted'); return { verdict: 'protect', reason: answer }; },
        classifyVideo: () => fileVerdict('safe', 0.01) });
      try {
        if (known) await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByPoster: { [thumbnail]: { url: source, tweetId } } } });
        h.window.document.querySelector('main').innerHTML = '<div id="cell"><div inert>' + (player ? '<video poster="' + thumbnail + '"></video>' : '') +
          '<img src="' + thumbnail + '"></div><a href="/someone/status/' + tweetId + '/video/1"></a></div>';
        await flush(h.window, 60);
        const label = [thumbnail === cut ? 'cut by X' : 'chosen', player ? 'player' : 'tile', known ? 'file known' : 'file unknown', answer].join(', ');
        assert.equal(h.window.document.querySelector('[data-tabcloser-media-state]').dataset.tabcloserMediaState, outcome, label);
        assert.equal(checks, tries, label);
      } finally { h.dom.window.close(); }
    }
  }
});

test('media X takes out of the page during its check is checked again when it is put back', async () => {
  for (const moment of ['waiting to come near', 'being checked', 'waiting for its post', 'between tries']) {
    let answer = moment === 'between tries' ? { verdict: 'protect', reason: 'error' } : { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
    const held = [];
    const timers = [];
    const h = await startCoordinator(twoPhotoPost, {
      config: moment === 'waiting for its post' ? groupConfig : undefined,
      prepare(window) {
        if (moment === 'waiting to come near') {
          const { IntersectionObserver } = window;
          window.IntersectionObserver = class extends IntersectionObserver { observe(target) { if (window.__near) super.observe(target); } };
        }
        const setTimeout = window.setTimeout.bind(window);
        window.setTimeout = (work, delay, ...rest) => (delay >= 1000 ? timers.push(work) : setTimeout(work, delay, ...rest));
      },
      classify: message => (moment === 'being checked' || (moment === 'waiting for its post' && /bbb/.test(message.url))
        ? new Promise(resolve => { held.push(() => resolve(answer)); }) : answer),
    });
    try {
      const article = h.window.document.querySelector('article');
      const state = () => h.window.document.getElementById('photo-a').dataset.tabcloserMediaState;
      assert.notEqual(state(), 'safe', moment);
      article.remove();
      h.window.document.body.appendChild(h.window.document.createElement('p'));
      for (const release of held.splice(0)) release();
      for (const work of timers.splice(0)) work();
      await new Promise(resolve => { h.window.setTimeout(resolve, moment === 'waiting for its post' ? 600 : 0); });
      await flush(h.window, 8);
      h.window.__near = true;
      answer = { verdict: 'safe', reason: 'visual', adultScore: 0.01 };
      h.window.document.body.appendChild(article);
      await flush(h.window, 8);
      for (const release of held.splice(0)) release();
      await flush(h.window, 12);
      assert.equal(state(), 'safe', moment);
    } finally { h.dom.window.close(); }
  }
});

test('a clip that shows one frame at several of the sampled times has one look, not several', async () => {
  const tweetId = '4222000000000000024';
  const source = 'https://video.twimg.com/amplify_video/422224/vid/low.mp4';
  for (const still of [true, false]) {
    const h = await startCoordinator('<main></main>', { url: 'https://x.com/someone/media',
      prepare(window) {
        probeFixture(window, source);
        if (!still) return;
        const pixels = { data: new Uint8ClampedArray(verdict.MODEL_INPUT_SIZE ** 2 * 4).fill(255), width: verdict.MODEL_INPUT_SIZE, height: verdict.MODEL_INPUT_SIZE };
        window.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {}, getImageData: () => pixels });
      },
      classify: message => ({ verdict: 'safe', reason: 'visual', adultScore: message.kind === 'url' ? 0.01 : 0.6 }) });
    try {
      await sendDirectVideoMetadata(h, tweetId, source);
      h.window.document.querySelector('main').innerHTML = customTile(tweetId);
      await flush(h.window, 40);
      assert.equal(h.classificationMessages.filter(message => message.kind === 'frame').length, still ? 1 : 2);
      assert.equal(h.window.document.getElementById('tile').dataset.tabcloserMediaState, still ? 'safe' : 'protected', 'one look must not back itself up');
    } finally { h.dom.window.close(); }
  }
});

test('a photo next to a video in the same post is still judged as a photo', async () => {
  const tweetId = '4222000000000000013';
  const source = 'https://video.twimg.com/amplify_video/422213/vid/low.mp4';
  const cell = (id, image, link) => '<div id="' + id + '"><div inert><img src="' + image + '"></div><a href="/someone/status/' + tweetId + link + '"></a></div>';
  const h = await startCoordinator('<main id="grid"></main>', {
    url: 'https://x.com/someone/media', prepare: window => probeFixture(window, source), classify: flaggedFramesOnly,
  });
  try {
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [],
      videoSourcesByPoster: { [customThumbnail]: { url: source, tweetId } } } });
    h.window.document.getElementById('grid').innerHTML = cell('photo', 'https://pbs.twimg.com/media/Holiday.jpg', '/photo/1');
    await flush(h.window, 24);
    const photo = h.window.document.getElementById('photo');
    assert.equal(h.window.TabCloserXCoordinator.isVideoRoot(photo), false);
    assert.equal(photo.dataset.tabcloserMediaState, 'safe');
    assert.deepEqual(h.classificationMessages.map(message => message.kind), ['url']);
    h.window.document.getElementById('grid').insertAdjacentHTML('beforeend', cell('video', customThumbnail, '/video/2'));
    await flush(h.window, 24);
    assert.equal(h.window.document.getElementById('video').dataset.tabcloserMediaState, 'protected');
  } finally { h.dom.window.close(); }
});

for (const address of ['/hashtag/test?src=hashtag_click&f=media', '/i/communities/1500000000000000000/media']) {
  test('the Media tab of ' + address.split('/')[1].replace('i', 'a community') + ' pages checks video frames too', async () => {
    const tweetId = '4222000000000000014';
    const source = 'https://video.twimg.com/amplify_video/422214/vid/low.mp4';
    const h = await startCoordinator('<main id="grid"></main>', {
      url: 'https://x.com' + address, prepare: window => probeFixture(window, source), classify: flaggedFramesOnly,
    });
    try {
      await sendDirectVideoMetadata(h, tweetId, source);
      h.window.document.getElementById('grid').innerHTML = customTile(tweetId);
      await flush(h.window, 24);
      assert.equal(h.window.document.getElementById('tile').dataset.tabcloserMediaState, 'protected');
    } finally { h.dom.window.close(); }
  });
}

test('late-2026 sibling-link native content-warning tiles are covered and click-blocked without affecting normal posts', async () => {
  const h = await startCoordinator(
    '<main>' +
      '<div id="warn-tile">' +
        '<div inert><span>Content warning: Nudity</span></div>' +
        '<a id="warn-link" class="absolute inset-0 z-10" href="/someone/status/4333000000000000003/photo/1"></a>' +
      '</div>' +
      '<article id="normal-post">' +
        '<a href="/someone/status/4333000000000000004"></a>' +
        '<div><span>Discussion about Content warning: Sensitive content labels on X.</span></div>' +
      '</article>' +
    '</main>',
    {
      sacredArt: true,
      config: {
        labeled: { enabled: true },
        model: { enabled: false, sensitivity: 'balanced' },
      },
    },
  );
  try {
    const tile = h.window.document.getElementById('warn-tile');
    const link = h.window.document.getElementById('warn-link');
    const post = h.window.document.getElementById('normal-post');
    assert.equal(tile.dataset.tabcloserMediaState, 'protected', 'late-2026 sibling-link warning tile should be protected');
    assert.equal(tile.dataset.tabcloserMediaReason, 'metadata');
    assert.ok(tile.querySelector('.tabcloser-media-overlay-art'), 'warning tile should show replacement art');
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    assert.equal(link.dispatchEvent(click), false, 'clicking the overlay link on a covered warning tile must be canceled');
    assert.equal(post.dataset.tabcloserMediaState, undefined, 'normal article mentioning warning words must stay untouched');
  } finally { h.dom.window.close(); }
});

// --- Phones ---
// Android's Back button, as a page sees it: it closes what was opened last.
const backButton = window => {
  const open = [];
  window.CloseWatcher = class CloseWatcher extends window.EventTarget {
    constructor() { super(); open.push(this); }
    destroy() { if (open.includes(this)) open.splice(open.indexOf(this), 1); }
  };
  return () => {
    const watcher = open.pop();
    watcher?.dispatchEvent(new window.Event('close'));
    return !!watcher;
  };
};

test('Android’s Back button closes the panel and the painting, one at a time, and nothing else', async () => {
  let back;
  const h = await startCoordinator(controlFixture, { interactions: true, sacredArt: true, prepare: window => { back = backButton(window); },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }) });
  try {
    const { document, MouseEvent } = h.window;
    const shown = () => ['.tabcloser-control-panel', '.tabcloser-lightbox'].map(selector => !!document.querySelector(selector));
    const openPanel = () => document.querySelector('.tabcloser-media-actions button').click();
    const openPainting = () => document.querySelector('.tabcloser-media-overlay').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    assert.equal(back(), false, 'with nothing open, Back leaves the page as usual');
    openPanel();
    assert.deepEqual([back(), shown()], [true, [false, false]]);
    openPainting();
    assert.deepEqual(shown(), [false, true]);
    assert.deepEqual([back(), shown()], [true, [false, false]]);
    openPanel();
    openPainting();
    assert.deepEqual([back(), shown()], [true, [true, false]]);
    assert.deepEqual([back(), shown()], [true, [false, false]]);
    // Closed another way, they take no press of Back with them.
    openPanel();
    [...document.querySelectorAll('.tabcloser-control-panel button')].find(node => node.textContent === 'Close').click();
    openPainting();
    document.querySelector('.tabcloser-lightbox-close').click();
    assert.deepEqual([shown(), back()], [[false, false], false]);
    // Firefox passes Escape on to what was opened last, unless the page took it.
    const escape = () => {
      if (document.body.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))) back();
      return shown();
    };
    openPanel();
    openPainting();
    assert.deepEqual([escape(), escape()], [[true, false], [false, false]], 'Escape closes one at a time as well');
  } finally { h.dom.window.close(); }
});

test('a finger can be held on the reveal button, and the panel steps aside for what it shows', async () => {
  const h = await startCoordinator(controlFixture, { interactions: true,
    prepare(window) {
      Object.defineProperty(window.document, 'visibilityState', { value: 'visible' });
      window.document.hasFocus = () => true;
    },
    classify: () => ({ verdict: 'protect', reason: 'visual', adultScore: 0.83 }),
    controlMessage: message => (message.type === 'xControlRevealStart'
      ? { ok: true, token: 'test', postId: '123', durationMs: 3000, deadline: Date.now() + 3000 }
      : { ok: true, posts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000 }) });
  try {
    const { document, Event, MouseEvent } = h.window;
    document.querySelector('.tabcloser-media-actions button').click();
    await flush(h.window, 3);
    const panel = document.querySelector('.tabcloser-control-panel');
    const hold = panel.querySelector('.tabcloser-hold');
    const touch = node => { const event = new Event('touchstart', { bubbles: true, cancelable: true }); node.dispatchEvent(event); return event.defaultPrevented; };
    assert.equal(touch(hold), true, 'or the browser would open its menu and end the reveal');
    assert.equal(touch(panel.querySelector('button:not(.tabcloser-hold)')), false, 'the other buttons are tapped as usual');
    hold.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    await flush(h.window, 3);
    assert.equal(document.getElementById('controlled-image').hasAttribute('data-tabcloser-revealed'), true);
    assert.equal(panel.hasAttribute('data-tabcloser-revealing'), true);
    hold.dispatchEvent(new MouseEvent('pointerleave'));
    assert.equal(document.getElementById('controlled-image').hasAttribute('data-tabcloser-revealed'), false);
    assert.equal(panel.hasAttribute('data-tabcloser-revealing'), false);
  } finally { h.dom.window.close(); }
});

// X's lists, and its video viewer, listen for a finger by themselves. Everything
// else of X, its photo viewer included, listens on the document.
const touchPhoto = id => '<div class="relative"><div inert><img id="photo-' + id + '" src="https://pbs.twimg.com/media/Adult' + id + '?format=jpg&name=small"></div><a href="/u/status/' + id + '/photo/1"></a></div>';
const touchPage = (inList, inViewer) => '<main>' + inList.map(id => post2026(id, touchPhoto(id))).join('') + '</main><div role="dialog" aria-modal="true"><ul><li>' + touchPhoto(inViewer) + '</li></ul></div>';
const listenAsX = (document, types) => {
  const heard = { list: [], page: [] };
  const note = (event, by) => by.push(event.type + (event.touches?.length > 1 ? ' of ' + event.touches.length : '') + (event.target.isConnected ? '' : ' from nowhere'));
  for (const type of types) {
    document.querySelector('main').addEventListener(type, event => note(event, heard.list));
    document.addEventListener(type, event => note(event, heard.page));
  }
  return heard;
};

test('a covered photo lets X’s viewer be swiped and its lists be pulled down, but never acts as a tap on the photo', async () => {
  const h = await startCoordinator(touchPage([811], 812), bareOptions);
  try {
    await flush(h.window, 12);
    const { document, MouseEvent, TouchEvent } = h.window;
    const types = ['pointerdown', 'touchstart', 'touchend', 'pointerup', 'mousedown', 'mouseup', 'click', 'contextmenu'];
    const heard = listenAsX(document, [...types, 'touchcancel']);
    // What X hears of it, and what Custos keeps the browser from doing.
    const press = (id, pointerType, { movedBy = 0, fingers = 1 } = {}) => {
      heard.list.length = heard.page.length = 0;
      const prevented = [];
      for (const type of types) {
        const finger = { clientX: 200 - (type === 'touchend' ? movedBy : 0), clientY: 300 };
        const event = type.startsWith('touch')
          ? new TouchEvent(type, { bubbles: true, cancelable: true, touches: Array(type === 'touchstart' ? fingers : fingers - 1).fill(finger), changedTouches: [finger] })
          : new MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'contextmenu' ? 2 : 0 });
        Object.defineProperty(event, 'pointerType', { value: pointerType });
        document.getElementById('photo-' + id).dispatchEvent(event);
        if (event.defaultPrevented) prevented.push(type);
      }
      return { list: [...heard.list], page: [...heard.page], prevented };
    };
    for (const id of [811, 812]) assert.equal(document.getElementById('photo-' + id).closest('[data-tabcloser-media-state]').dataset.tabcloserMediaState, 'protected');
    const prevented = ['click', 'contextmenu'];
    assert.deepEqual(press(811, 'touch'), { list: ['touchstart', 'touchend'], page: [], prevented }, 'X’s list can be pulled down to refresh it');
    assert.deepEqual(press(812, 'touch', { movedBy: 90 }), { list: [], page: ['touchstart', 'touchend'], prevented }, 'the viewer goes to the next photo');
    assert.deepEqual(press(812, 'touch', { fingers: 3 }), { list: [], page: ['touchstart of 3', 'touchend of 2'], prevented }, 'several fingers are no tap');
    assert.deepEqual(press(812, 'touch', { movedBy: 4 }), { list: [], page: ['touchstart', 'touchcancel'], prevented }, 'a tap does not make X’s buttons disappear');
    // A mouse makes no touch events.
    types.splice(1, 2);
    assert.deepEqual(press(811, 'mouse'), { list: ['contextmenu'], page: ['contextmenu'], prevented: ['click'] }, 'a right-click offers Custos’s own items');
  } finally { h.dom.window.close(); }
});

test('X’s list or viewer follows a finger to the end, even if the touched photo turns out harmless meanwhile', async () => {
  const finish = {};
  const h = await startCoordinator(touchPage([821, 823], 822), { ...bareOptions,
    classify: message => new Promise(resolve => { finish[/Adult(\d+)/.exec(message.url)[1]] = () => resolve({ verdict: 'safe', reason: 'visual', adultScore: 0.01 }); }) });
  try {
    await flush(h.window, 12);
    const { document, TouchEvent } = h.window;
    const heard = listenAsX(document, ['touchstart', 'touchmove', 'touchend']);
    const coverOf = id => document.getElementById('photo-' + id).closest('[data-tabcloser-media-state]').querySelector('.tabcloser-media-overlay');
    for (const [id, who] of [[821, 'list'], [822, 'page']]) {
      const cover = coverOf(id);
      assert.ok(!cover.matches('[data-press-control], [role="slider"], [role="group"]'), 'X’s video viewer does not follow a finger on these');
      const move = (type, x, left = []) => cover.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? left : [{ clientX: x, clientY: 300 }], changedTouches: [{ clientX: x, clientY: 300 }] }));
      move('touchstart', 200);
      move('touchend', 200);
      await flush(h.window, 4);
      assert.equal(coverOf(id), cover, 'a touch alone uncovers nothing');
      heard.list.length = heard.page.length = 0;
      move('touchstart', 200);
      move('touchmove', 150);
      finish[id]();
      await flush(h.window, 12);
      assert.equal(coverOf(id), null, 'the photo is shown at once');
      assert.equal(cover.style.display, 'none');
      move('touchmove', 100);
      move('touchend', 100, [{ clientX: 10, clientY: 10 }]);
      await flush(h.window, 2);
      assert.ok(cover.isConnected, 'another finger is still down');
      move('touchend', 100);
      assert.deepEqual(heard[who], ['touchstart', 'touchmove', 'touchmove', 'touchend', 'touchend']);
      await flush(h.window, 2);
      assert.equal(cover.isConnected, false, 'nothing is left behind');
    }
    const untouched = coverOf(823);
    finish[823]();
    await flush(h.window, 12);
    assert.equal(untouched.isConnected, false, 'a cover without a finger on it goes by itself');
  } finally { h.dom.window.close(); }
});

// X's video viewer on phones shows videos of several posts, one below the other,
// without a link to any of them. The address names the one on the screen.
test('in X’s video viewer on phones, each video goes by its own post and not by the address', async () => {
  const names = ['7', '8', '11'];
  const posts = ['361', '362', '363'];
  const h = await startCoordinator('<main></main>', { ...bareOptions, url: 'https://x.com/u/status/361/mediaviewer', classifyVideo: () => harmlessClip });
  try {
    const { document, history } = h.window;
    await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: ['362'], videoSourcesByTweetId: {},
      videoSourcesByPoster: Object.fromEntries(names.map((name, index) => [stillAddress(name), { url: 'https://video.twimg.com/amplify_video/' + name + '/vid/low.mp4', tweetId: posts[index] }])) } });
    document.querySelector('main').innerHTML = [...names, '12'].map(name => bareMedium('', name)).join('');
    for (const id of ['361', '362', '363']) {
      history.pushState(null, '', '/u/status/' + id + '/mediaviewer');
      await flush(h.window, 24);
      assert.deepEqual([...document.querySelectorAll('video')].map(player => h.window.statusIdFor(player)), [...posts, id], 'one X’s data does not know goes by the address');
      assert.deepEqual(names.map(name => bareState(h, name)), ['safe,safe', 'protected,protected', 'safe,safe'], 'X’s label is for the second one alone');
    }
  } finally { h.dom.window.close(); }
});

// Firefox for Android leaves a canvas empty that a video is drawn into.
const emptyVideoFrames = window => {
  const { getContext } = window.HTMLCanvasElement.prototype;
  window.HTMLCanvasElement.prototype.getContext = function getContextOfPhone(kind) {
    const context = getContext.call(this, kind);
    let empty = false;
    return { ...context,
      drawImage(source, ...rest) { empty = source.tagName === 'VIDEO'; context.drawImage(source, ...rest); },
      getImageData(...area) { const image = context.getImageData(...area); if (empty) image.data.fill(0); return image; },
    };
  };
};

test('a video takes a place only when it has a frame to read, and what is seen in it is kept', async () => {
  const source = 'https://video.twimg.com/amplify_video/591/vid/low.mp4';
  const tile = '<main><article><a href="/someone/status/591"><time>1h</time></a><div id="player" data-testid="videoComponent">' +
    '<video poster="https://pbs.twimg.com/amplify_video_thumb/591/img/p.jpg" src="blob:https://x.com/591"></video></div></article></main>';
  const cases = {
    loads: [{}, 'protected', ['takeVideoPlace 0', 'keepVideoLooks 2 true']],
    'without its centers': [{ sensitivity: 'lenient' }, 'protected', ['takeVideoPlace 0', 'keepVideoLooks 3 false']],
    'never loads': [{ loads: false }, 'safe', []],
    'stops before its first frame': [{ arrives: false }, 'safe', []],
    'another tab took the last place': [{ place: false, empty: true }, 'safe', ['takeVideoPlace 0']],
  };
  for (const [label, [{ loads = true, arrives = true, place = true, empty = false, sensitivity = 'balanced' }, outcome, expected]] of Object.entries(cases)) {
    const said = [];
    let wait, frames = 0;
    const h = await startCoordinator(tile, { url: 'https://x.com/home', config: { labeled: { enabled: true }, model: { enabled: true, sensitivity } },
      prepare(window) {
        wait = heldWaits(window);
        withPlayback(window);
        if (empty) emptyVideoFrames(window);
        if (loads) probeFixture(window, source);
        const { createElement } = window.document;
        if (!arrives) window.document.createElement = (...name) => Object.defineProperty(createElement(...name), 'currentTime', { configurable: true, get: () => 0, set() {} });
      },
      classify: message => { if (message.kind === 'frame') frames += 1; return laterFrameClassifier(message); },
      classifyVideo: () => ({ verdict: 'safe', reason: 'unsupported', probeError: 'no decoder', webgl: true, samplesChecked: 0 }),
      readingVideo(message) {
        said.push([message.type, frames, message.centers].join(' ').trim());
        if (message.type === 'takeVideoPlace') { assert.equal(message.thumbnail, 0.01); return place; }
        assert.deepEqual([message.url, message.samplesChecked, message.frames.map(frame => frame.full)], [source, frames, [0.02, 0.9, 0.9].slice(0, frames)]);
      } });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 591: source } } });
      for (let turn = 0; turn < 6; turn += 1) await wait();
      assert.deepEqual([h.window.document.getElementById('player').dataset.tabcloserMediaState, said], [outcome, expected], label);
    } finally { h.dom.window.close(); }
  }
});

test('where a phone may not read a video’s frames, its thumbnail decides, at once and for good', async () => {
  for (const [adultScore, outcome] of [[0.02, 'safe'], [0.6, 'protected']]) {
    let wait, loaded = 0, asked = 0;
    const source = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/low.mp4';
    const h = await startCoordinator('<main></main>', { url: 'https://x.com/home',
      prepare(window) {
        wait = heldWaits(window);
        withPlayback(window);
        emptyVideoFrames(window);
        probeFixture(window, source(581));
        const createElement = window.document.createElement.bind(window.document);
        window.document.createElement = (name, options) => { if (name === 'video') loaded += 1; return createElement(name, options); };
      },
      classify: () => ({ verdict: adultScore >= 0.5 ? 'protect' : 'safe', reason: 'visual', adultScore }),
      classifyVideo: () => { asked += 1; return { verdict: 'safe', reason: 'unsupported', probeError: 'no decoder', webgl: false, samplesChecked: 0 }; } });
    try {
      await h.sendContentMessage({ type: 'xSensitiveMediaMetadata', metadata: { urls: [], tweetIds: [], videoSourcesByTweetId: { 581: source(581), 582: source(582) } } });
      // Nothing tells that a canvas stays empty until one video has been tried.
      for (const [id, tries] of [[581, 1], [582, 1]]) {
        h.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<article><a href="/someone/status/' + id + '"><time>1h</time></a>' +
          '<div id="player-' + id + '" data-testid="videoComponent"><video poster="https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/p.jpg" src="blob:https://x.com/' + id + '"></video></div></article>');
        await flush(h.window, 30);
        const player = h.window.document.getElementById('player-' + id);
        assert.deepEqual([player.dataset.tabcloserMediaState, loaded], [outcome, tries], String(id));
        const before = asked;
        player.querySelector('video').dispatchEvent(new h.window.Event('playing'));
        await wait();
        assert.deepEqual([player.dataset.tabcloserMediaState, asked, loaded], [outcome, before, tries], id + ': no further try can help');
      }
      assert.ok(h.classificationMessages.every(message => message.kind === 'url'), 'an empty frame is never judged');
    } finally { h.dom.window.close(); }
  }
});

test('in labeled mode, a flagged profile from UserByScreenName hides slim-author timeline media in either delivery order, plus re-shared source-status videos', async () => {
  const html =
    '<main>' +
      '<div role="article" data-href="/flagged/status/7101"><article role="none">' +
        '<div id="post-before" inert><img src="https://pbs.twimg.com/amplify_video_thumb/7101/img/a?format=jpg"></div>' +
      '</article></div>' +
      '<div role="article" data-href="/flagged/status/7102"><article role="none">' +
        '<div id="post-after" inert><img src="https://pbs.twimg.com/amplify_video_thumb/7102/img/b?format=jpg"></div>' +
      '</article></div>' +
      '<div role="article" data-href="/clean/status/7103"><article role="none">' +
        '<div id="post-clean" inert><img src="https://pbs.twimg.com/media/CLEAN7103?format=jpg"></div>' +
      '</article></div>' +
      '<div role="article" data-href="/reposter/status/7104"><article role="none">' +
        '<div id="post-reshare" inert><img src="https://pbs.twimg.com/amplify_video_thumb/7104/img/c?format=jpg"></div>' +
      '</article></div>' +
    '</main>';
  const h = await startCoordinator(html, {
    url: 'https://x.com/flagged',
    config: { labeled: { enabled: true }, model: { enabled: false, sensitivity: 'balanced' } },
  });
  try {
    // 1. Timeline arrives BEFORE UserByScreenName: slim tweets with no inline author flag.
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        flaggedAuthorIds: [],
        mediaTweets: [
          { id: '7101', authors: ['9001'], sources: [], urls: ['https://pbs.twimg.com/amplify_video_thumb/7101/img/a'] },
          { id: '7103', authors: ['9002'], sources: [], urls: ['https://pbs.twimg.com/media/CLEAN7103'] },
          { id: '7104', authors: ['9003'], sources: ['8800'], urls: ['https://pbs.twimg.com/amplify_video_thumb/7104/img/c'] },
        ],
      },
    });
    assert.equal(h.window.document.getElementById('post-before').dataset.tabcloserMediaState, undefined);
    assert.equal(h.window.document.getElementById('post-clean').dataset.tabcloserMediaState, undefined);

    // 2. UserByScreenName arrives flagging author 9001 -> already-mounted post 7101 is hidden immediately.
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: [], flaggedAuthorIds: ['9001'], mediaTweets: [] },
    });
    assert.equal(h.window.document.getElementById('post-before').dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.document.getElementById('post-before').dataset.tabcloserMediaReason, 'metadata');
    assert.equal(h.window.document.getElementById('post-clean').dataset.tabcloserMediaState, undefined, 'unflagged author stays untouched');

    // 3. Subsequent scroll page arrives AFTER UserByScreenName -> post 7102 by 9001 is hidden immediately too.
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: {
        urls: [],
        tweetIds: [],
        flaggedAuthorIds: [],
        mediaTweets: [{ id: '7102', authors: ['9001'], sources: [], urls: ['https://pbs.twimg.com/amplify_video_thumb/7102/img/b'] }],
      },
    });
    assert.equal(h.window.document.getElementById('post-after').dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.document.getElementById('post-after').dataset.tabcloserMediaReason, 'metadata');

    // 4. Original source tweet 8800 is labeled -> re-shared video post 7104 is promoted and hidden.
    await h.sendContentMessage({
      type: 'xSensitiveMediaMetadata',
      metadata: { urls: [], tweetIds: ['8800'], flaggedAuthorIds: [], mediaTweets: [] },
    });
    assert.equal(h.window.document.getElementById('post-reshare').dataset.tabcloserMediaState, 'protected');
    assert.equal(h.window.document.getElementById('post-reshare').dataset.tabcloserMediaReason, 'metadata');
    const origin = id => h.window.TabCloserXCoordinator.labelOriginFor(h.window.document.getElementById(id));
    assert.deepEqual(['post-before', 'post-after', 'post-clean', 'post-reshare'].map(origin), ['account', 'account', null, 'source']);
  } finally { h.dom.window.close(); }
});
