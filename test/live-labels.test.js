const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const metadata = require('../x-metadata.js');

const script = side => readFileSync(path.join(__dirname, '../tools/live/bridge-' + side + '.js'), 'utf8');

test('a fixed X viewer above a collapsed page reports the playing video, but not the next slide', () => {
  const { window } = new JSDOM(`
    <div id="page"><div id="fixed"><div role="dialog">
      <video id="playing"></video><video id="next"></video>
    </div></div></div>`, { url: 'https://x.com/example/status/10001/video/1', runScripts: 'outside-only' });
  try {
    const listener = { addListener() {} };
    window.browser = { runtime: { connect: () => ({ onMessage: listener, onDisconnect: listener }) } };
    window.document.elementsFromPoint = () => [];
    window.getComputedStyle = node => ({
      position: node.id === 'fixed' ? 'fixed' : 'static',
      overflowX: 'hidden', overflowY: 'hidden',
    });
    window.Element.prototype.getBoundingClientRect = function () {
      const left = this.id === 'next' ? 600 : 0;
      const top = this.id === 'page' ? 4900 : 0;
      return new window.DOMRect(left, top, 600, top ? 0 : 500);
    };
    let result;
    window.postMessage = message => { result = JSON.parse(message.payload); };
    window.eval(script('content'));
    window.dispatchEvent(new window.MessageEvent('message', {
      source: window, data: { custosLiveRequest: 'test', payload: '{"action":"summary"}' },
    }));
    assert.deepEqual(result.page.media.map(item => item.inView), [true, false]);
  } finally { window.close(); }
});

test('the recorder keeps the original search and matching profile flag across viewer navigation in one tab', async () => {
  let connect, receive, report, now = 100;
  const deferred = [];
  const event = { addListener() {} };
  const context = vm.createContext({
    CUSTOS_LIVE_TEST: { attach: { build: 'test' } },
    console: { ...console }, Date: { now: () => now }, TabCloserXMetadata: metadata,
    setTimeout(fn, delay) { if (delay === 50) deferred.push(fn); },
    browser: {
      storage: { session: { get: async () => ({ custosLiveHello: 'test' }) } },
      runtime: { onConnect: { addListener(fn) { connect = fn; } }, getManifest: () => ({}) },
      tabs: { sendMessage() {}, query: async () => [] },
      webRequest: { onBeforeRequest: event, onCompleted: event, onErrorOccurred: event },
    },
    state: { xProtection: {} },
    fetch: async (_, { body }) => { report = JSON.parse(body); return { ok: true }; },
    collectXPayloads(tab, [payload]) { return { metadata: metadata.extractPayloadBundle(payload) }; },
  });
  vm.runInContext(script('background'), context);
  connect({ name: 'custosLiveTest', sender: { tab: { id: 1 } }, postMessage() {},
    onMessage: { addListener(fn) { receive = fn; } } });
  const post = {
    __typename: 'Tweet', rest_id: '10001', legacy: { possibly_sensitive: false },
    core: { user_results: { result: { __typename: 'User', rest_id: '20001' } } },
    media_entities2: [{ media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/123/img/poster.jpg' }],
  };
  const send = (tab, operation, payload) => context.collectXPayloads(tab, [payload], { source: 'graphql', operation });
  const user = { __typename: 'User', rest_id: '20001', possibly_sensitive: true };
  send(1, 'SearchByRawQuery', post);
  now = 200;
  send(1, 'UserByScreenName', user);
  now = 300;
  send(1, 'tweetMediaViewerQuery', post);
  send(1, 'TweetDetail', [post, post, post].map(item => structuredClone(item)));
  send(1, 'UserOriginalsTimeline', post);
  send(2, 'UserByScreenName', user);
  send(2, 'TweetDetail', { ...post, legacy: { possibly_sensitive: true } });
  now = 400;
  deferred.forEach(fn => fn());
  const capture = loadedAt => receive({ action: 'attachReport', since: 250, loadedAt, page: { media: [{ postId: '10001' }] } });
  await capture(50);
  const observations = report.background.posts['10001'];
  assert.ok(observations.every(item => item.tab === 1 && !item.custosLabeled));
  assert.equal(observations.find(item => item.operation === 'SearchByRawQuery')?.time, 100);
  assert.deepEqual(observations[0].authorFlag, { operation: 'UserByScreenName', time: 200 });
  await capture(240);
  assert.ok(report.background.posts['10001'].every(item => !item.authorFlag && item.time >= 240));
});
